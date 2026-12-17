/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

// Which streams Kibana puts in the base and version docs of an agentless policy, next to the
// params those docs carry. Two synthetic packages with the same two aws-s3 inputs: one has no
// agent version condition, the other has the package condition `^9.7.0`. The template of the
// second input adds `content_type` only for agents `^9.7.0`.

jest.mock('../app_context', () => {
  const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return {
    appContextService: {
      getLogger: () => logger,
      getKibanaVersion: () => '9.7.0',
      getExperimentalFeatures: () => ({ enableVersionSpecificPolicies: true }),
    },
  };
});

jest.mock('../agents', () => ({
  getAvailableVersions: jest.fn().mockResolvedValue(['9.7.0', '9.6.0', '8.19.0']),
}));

jest.mock('../agent_policy', () => ({
  agentPolicyService: { getFullAgentPolicy: jest.fn() },
}));

import type {
  FleetServerPolicy,
  FullAgentPolicy,
  FullAgentPolicyInput,
  PackageInfo,
  PackagePolicy,
} from '../../types';
import type { PackagePolicyAssetsMap } from '../../../common/types';
import { agentPolicyService } from '../agent_policy';
import { buildAgentlessParams } from '../agent_policies/agentless_params';
import { storedPackagePolicyToAgentInputs } from '../agent_policies/package_policies_to_agent_inputs';
import { _compilePackagePolicyInputs } from '../package_policy';

import fakeVersionsParams from './__fixtures__/version_selection/fake_versions.params.json';
import fakeVersionsGatedParams from './__fixtures__/version_selection/fake_versions_gated.params.json';

import { getVersionSpecificPolicies } from './version_specific_policies';

const AGENT_POLICY_ID = 'fake-agent-policy-0001';
const PACKAGE_POLICY_ID = 'fake-package-policy-0001';
const VERSIONS = ['9.6', '9.7'];

// The aws-s3 stream templates of the first and second inputs.
const FIRST_TEMPLATE = 'queue_url: {{queue_url}}\nrole_arn: {{role_arn}}\n';
const SECOND_TEMPLATE = [
  'queue_url: {{queue_url}}',
  'role_arn: {{role_arn}}',
  '{{#semverSatisfies _meta.agent.version "^9.7.0"}}',
  'content_type: application/json',
  '{{/semverSatisfies}}',
  '',
].join('\n');

const ROLE_ARN = 'arn:aws:iam::123456789012:role/fake-reader';
const queueUrl = (dataStream: string) =>
  `https://sqs.eu-central-1.amazonaws.com/123456789012/fake-${dataStream}-queue`;

function fakePackageInfo(name: string, agentVersionCondition?: string): PackageInfo {
  const dataStream = (path: string) => ({
    type: 'logs',
    dataset: `${name}.${path}`,
    path,
    title: path,
    release: 'ga',
    package: name,
    streams: [
      {
        input: 'aws-s3',
        template_path: 'aws-s3.yml.hbs',
        title: path,
        description: path,
        vars: [
          { name: 'queue_url', type: 'text', title: 'Queue URL' },
          { name: 'role_arn', type: 'text', title: 'Role ARN' },
        ],
      },
    ],
  });
  const policyTemplate = (path: string) => ({
    name: path,
    title: path,
    description: path,
    data_streams: [path],
    inputs: [{ type: 'aws-s3', title: path, description: path }],
  });
  return {
    name,
    title: name,
    version: '1.0.0',
    type: 'integration',
    format_version: '3.0.0',
    ...(agentVersionCondition ? { conditions: { agent: { version: agentVersionCondition } } } : {}),
    policy_templates: [policyTemplate('first'), policyTemplate('second')],
    data_streams: [dataStream('first'), dataStream('second')],
  } as unknown as PackageInfo;
}

function fakeAssetsMap(name: string): PackagePolicyAssetsMap {
  return new Map([
    [`/${name}-1.0.0/data_stream/first/agent/stream/aws-s3.yml.hbs`, Buffer.from(FIRST_TEMPLATE)],
    [`/${name}-1.0.0/data_stream/second/agent/stream/aws-s3.yml.hbs`, Buffer.from(SECOND_TEMPLATE)],
  ]) as PackagePolicyAssetsMap;
}

function fakePackagePolicy(name: string): PackagePolicy {
  const input = (path: string) => ({
    type: 'aws-s3',
    policy_template: path,
    enabled: true,
    streams: [
      {
        id: `aws-s3-${name}.${path}-${PACKAGE_POLICY_ID}`,
        enabled: true,
        data_stream: { type: 'logs', dataset: `${name}.${path}` },
        vars: {
          queue_url: { type: 'text', value: queueUrl(path) },
          role_arn: { type: 'text', value: ROLE_ARN },
        },
      },
    ],
  });
  return {
    id: PACKAGE_POLICY_ID,
    name: 'fake',
    namespace: 'default',
    enabled: true,
    supports_agentless: true,
    package: { name, title: name, version: '1.0.0' },
    policy_ids: [AGENT_POLICY_ID],
    revision: 1,
    inputs: [input('first'), input('second')],
  } as unknown as PackagePolicy;
}

/** The streams of a doc: membership by stream ID, and the template output that differs. */
interface DocStreams {
  policy_id: string;
  compiled: Record<string, { content_type?: string }>;
  params: string[];
}

function docStreams(doc: FleetServerPolicy): DocStreams {
  const inputs = (doc.data?.inputs ?? []) as FullAgentPolicyInput[];
  return {
    policy_id: doc.policy_id,
    compiled: Object.fromEntries(
      inputs.flatMap((input) =>
        (input.streams ?? []).map((stream) => [
          stream.id,
          stream.content_type !== undefined ? { content_type: stream.content_type } : {},
        ])
      )
    ),
    params: (doc.agentless_params?.inputs ?? []).flatMap((input) =>
      input.streams.map((stream) => stream.id)
    ),
  };
}

/**
 * Compiles the package policy as Kibana saves it (no agent version), then writes the base doc and
 * the version docs as `deployPolicies` does. A recompile for an agent version goes through the
 * same `_compilePackagePolicyInputs` that fills `inputs_for_versions`.
 */
async function deployDocs(packageInfo: PackageInfo) {
  const assetsMap = fakeAssetsMap(packageInfo.name);
  const packagePolicy = fakePackagePolicy(packageInfo.name);
  const fullPolicyFor = (agentVersion?: string): FullAgentPolicy =>
    ({
      id: AGENT_POLICY_ID,
      revision: 1,
      inputs: storedPackagePolicyToAgentInputs(
        {
          ...packagePolicy,
          inputs: _compilePackagePolicyInputs(
            packageInfo,
            packagePolicy.vars,
            packagePolicy.inputs,
            assetsMap,
            agentVersion
          ),
        },
        packageInfo,
        'default',
        'default'
      ),
      secret_references: [],
    }) as unknown as FullAgentPolicy;

  const getFullAgentPolicy = agentPolicyService.getFullAgentPolicy as jest.Mock;
  getFullAgentPolicy.mockReset();
  getFullAgentPolicy.mockImplementation(async (_soClient, _id, { agentVersion }) =>
    fullPolicyFor(agentVersion)
  );

  const fullPolicy = fullPolicyFor();
  const params = buildAgentlessParams({
    agentPolicy: { id: AGENT_POLICY_ID, revision: 1, namespace: 'default' },
    packagePolicy,
    packageInfo,
    useOutput: 'default',
  });
  const base: FleetServerPolicy = {
    '@timestamp': '2026-12-17T00:00:00.000Z',
    revision_idx: 1,
    coordinator_idx: 0,
    data: fullPolicy as unknown as FleetServerPolicy['data'],
    policy_id: AGENT_POLICY_ID,
    policy_base_id: AGENT_POLICY_ID,
    default_fleet_server: false,
    agentless_params: params,
  };
  const variants = await getVersionSpecificPolicies({} as any, base, fullPolicy, VERSIONS);
  return { params, docs: [base, ...variants], recompiled: getFullAgentPolicy.mock.calls.length };
}

const streamId = (name: string, path: string) => `aws-s3-${name}.${path}-${PACKAGE_POLICY_ID}`;

describe('agentless version docs: selected streams and params', () => {
  it('builds the params of the version selection fixtures', async () => {
    for (const [info, fixture] of [
      [fakePackageInfo('fake_versions'), fakeVersionsParams],
      [fakePackageInfo('fake_versions_gated', '^9.7.0'), fakeVersionsGatedParams],
    ] as const) {
      const { params } = await deployDocs(info);
      expect(params).toEqual(fixture.agentless_params);
    }
  });

  it('keeps both inputs of a package without an agent version condition in every doc', async () => {
    const name = 'fake_versions';
    const { docs, recompiled } = await deployDocs(fakePackageInfo(name));
    const both = [streamId(name, 'first'), streamId(name, 'second')];

    expect(recompiled).toBe(VERSIONS.length);
    expect(docs.map(docStreams)).toEqual([
      {
        policy_id: AGENT_POLICY_ID,
        compiled: { [both[0]]: {}, [both[1]]: {} },
        params: both,
      },
      {
        policy_id: `${AGENT_POLICY_ID}#9.6`,
        compiled: { [both[0]]: {}, [both[1]]: {} },
        params: both,
      },
      {
        policy_id: `${AGENT_POLICY_ID}#9.7`,
        compiled: { [both[0]]: {}, [both[1]]: { content_type: 'application/json' } },
        params: both,
      },
    ]);
  });

  it('drops every input of a package with an agent version condition from a version doc below it, but the params keep them', async () => {
    const name = 'fake_versions_gated';
    const { docs, recompiled } = await deployDocs(fakePackageInfo(name, '^9.7.0'));
    const both = [streamId(name, 'first'), streamId(name, 'second')];

    // Every input has `meta.package.agentVersion`, so the version docs are not recompiled: the
    // template condition keeps its value of the base doc (no agent version), also in `#9.7`.
    expect(recompiled).toBe(0);
    expect(docs.map(docStreams)).toEqual([
      {
        policy_id: AGENT_POLICY_ID,
        compiled: { [both[0]]: {}, [both[1]]: {} },
        params: both,
      },
      {
        policy_id: `${AGENT_POLICY_ID}#9.6`,
        compiled: {},
        params: both,
      },
      {
        policy_id: `${AGENT_POLICY_ID}#9.7`,
        compiled: { [both[0]]: {}, [both[1]]: {} },
        params: both,
      },
    ]);
  });

  it('filters by package, not by input: on one agent policy the unconditional package stays in the doc below the condition', async () => {
    const plain = fakePackageInfo('fake_versions');
    const gated = fakePackageInfo('fake_versions_gated', '^9.7.0');
    const inputsOf = (info: PackageInfo) =>
      storedPackagePolicyToAgentInputs(
        {
          ...fakePackagePolicy(info.name),
          inputs: _compilePackagePolicyInputs(
            info,
            undefined,
            fakePackagePolicy(info.name).inputs,
            fakeAssetsMap(info.name)
          ),
        },
        info,
        'default',
        'default'
      );
    const fullPolicy = {
      id: AGENT_POLICY_ID,
      revision: 1,
      inputs: [...inputsOf(plain), ...inputsOf(gated)],
      secret_references: [],
    } as unknown as FullAgentPolicy;
    (agentPolicyService.getFullAgentPolicy as jest.Mock).mockResolvedValue(fullPolicy);

    const [doc96, doc97] = await getVersionSpecificPolicies(
      {} as any,
      { policy_id: AGENT_POLICY_ID, data: fullPolicy } as unknown as FleetServerPolicy,
      fullPolicy,
      VERSIONS
    );

    expect(Object.keys(docStreams(doc96).compiled)).toEqual([
      streamId('fake_versions', 'first'),
      streamId('fake_versions', 'second'),
    ]);
    expect(Object.keys(docStreams(doc97).compiled)).toHaveLength(4);
  });
});
