/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { AgentlessParams } from '../../../common/types';
import type { AgentPolicy, PackageInfo, PackagePolicy } from '../../types';

import { buildAgentlessParams, getAgentlessParamsPackagePolicy } from './agentless_params';
import {
  agentlessParamsSchemaErrors,
  fleetPolicyDoc,
  fleetPolicyDocOverrides,
} from './__fixtures__/agentless_params';

const PACKAGE_POLICY_ID = '11111111-2222-4333-8444-555555555555';
const ACCESS_KEY_SECRET_ID = 'fake-secret-id-access-key-id-0001';
const SECRET_ACCESS_KEY_SECRET_ID = 'fake-secret-id-secret-access-key-0001';

const fixtureParams = fleetPolicyDoc.agentless_params;

const agentPolicy: Pick<AgentPolicy, 'id' | 'revision' | 'namespace' | 'overrides'> = {
  id: 'policy-aws-cloudtrail-0001',
  revision: 3,
  namespace: 'default',
};

/** The package policy saved object that the params of `fleet_policy_doc.json` describe. */
function cloudtrailPackagePolicy(): PackagePolicy {
  const { vars, inputs, global_data_tags: globalDataTags } = structuredClone(fixtureParams);
  const [fixtureS3Input, fixtureCloudwatchInput] = inputs;
  return {
    id: PACKAGE_POLICY_ID,
    name: 'aws-cloudtrail-1',
    namespace: 'default',
    enabled: true,
    supports_agentless: true,
    output_id: null,
    package: { name: 'aws', version: '3.9.0', title: 'AWS' },
    global_data_tags: globalDataTags,
    vars: {
      ...vars,
      access_key_id: { type: 'password', value: { isSecretRef: true, id: ACCESS_KEY_SECRET_ID } },
      secret_access_key: {
        type: 'password',
        value: { isSecretRef: true, id: SECRET_ACCESS_KEY_SECRET_ID },
      },
    },
    var_group_selections: { credential_type: 'access_keys' },
    secret_references: [{ id: ACCESS_KEY_SECRET_ID }, { id: SECRET_ACCESS_KEY_SECRET_ID }],
    inputs: [
      {
        ...fixtureS3Input,
        keep_enabled: false,
        compiled_input: { type: 'aws-s3' },
        streams: [
          {
            ...fixtureS3Input.streams[0],
            keep_enabled: false,
            release: 'ga',
            data_stream: {
              ...fixtureS3Input.streams[0].data_stream,
              elasticsearch: { dynamic_dataset: false },
            },
            compiled_stream: { queue_url: 'https://sqs.example/compiled' },
          },
        ],
      },
      {
        ...fixtureCloudwatchInput,
        streams: [{ ...fixtureCloudwatchInput.streams[0], compiled_stream: {} }],
      },
    ],
    revision: 1,
    policy_ids: [agentPolicy.id],
    created_at: '2026-12-14T09:00:00.000Z',
    created_by: 'fake-user',
    updated_at: '2026-12-14T09:00:00.000Z',
    updated_by: 'fake-user',
  } as PackagePolicy;
}

describe('getAgentlessParamsPackagePolicy', () => {
  const packagePolicy = cloudtrailPackagePolicy();

  it('returns the package policy of an agentless agent policy', () => {
    expect(
      getAgentlessParamsPackagePolicy({
        supports_agentless: true,
        package_policies: [packagePolicy],
      })
    ).toBe(packagePolicy);
  });

  it.each([
    ['not agentless', { supports_agentless: false, package_policies: [packagePolicy] }],
    ['agentless flag unset', { package_policies: [packagePolicy] }],
    ['without package policies', { supports_agentless: true, package_policies: [] }],
    [
      'with two package policies',
      { supports_agentless: true, package_policies: [packagePolicy, packagePolicy] },
    ],
  ])('returns undefined for an agent policy %s', (_name, policy) => {
    expect(getAgentlessParamsPackagePolicy(policy)).toBeUndefined();
  });
});

describe('buildAgentlessParams', () => {
  const build = (
    packagePolicy: PackagePolicy,
    extra: { packageInfo?: PackageInfo; agentPolicy?: Partial<AgentPolicy> } = {}
  ) =>
    buildAgentlessParams({
      agentPolicy: { ...agentPolicy, ...extra.agentPolicy },
      packagePolicy,
      packageInfo: extra.packageInfo,
      useOutput: 'default',
    });

  it('builds the params of the contract fixture fleet_policy_doc.json', () => {
    const params = build(cloudtrailPackagePolicy());

    expect(params).toEqual(fixtureParams);
    expect(agentlessParamsSchemaErrors(params)).toEqual([]);
  });

  it('copies overrides, config and conditions as in the contract fixture fleet_policy_doc_overrides.json', () => {
    const overridesParams = fleetPolicyDocOverrides.agentless_params as AgentlessParams;
    const base = cloudtrailPackagePolicy();
    const packagePolicy = {
      ...base,
      global_data_tags: overridesParams.global_data_tags,
      condition: overridesParams.condition,
      overrides: overridesParams.overrides?.package_policy,
      inputs: [
        {
          ...base.inputs[0],
          config: overridesParams.inputs[0].config,
          streams: [
            {
              ...base.inputs[0].streams[0],
              condition: overridesParams.inputs[0].streams[0].condition,
            },
          ],
        },
        base.inputs[1],
      ],
    } as PackagePolicy;

    const params = build(packagePolicy, {
      agentPolicy: { overrides: overridesParams.overrides?.agent_policy },
    });

    expect(params).toEqual(overridesParams);
    expect(agentlessParamsSchemaErrors(params)).toEqual([]);
  });

  it('fails the schema check for a field copied from the saved object', () => {
    const params = build(cloudtrailPackagePolicy());
    const withCompiledStream = {
      ...params,
      inputs: [
        { ...params.inputs[0], streams: [{ ...params.inputs[0].streams[0], compiled_stream: {} }] },
      ],
    };

    expect(agentlessParamsSchemaErrors(withCompiledStream)).not.toEqual([]);
  });

  it('writes a placeholder list for a multi secret var', () => {
    const packagePolicy = cloudtrailPackagePolicy();
    packagePolicy.vars!.headers = {
      type: 'password',
      value: { isSecretRef: true, ids: ['fake-secret-id-a', 'fake-secret-id-b'] },
    };

    expect(build(packagePolicy).vars!.headers).toEqual({
      type: 'password',
      value: ['$co.elastic.secret{fake-secret-id-a}', '$co.elastic.secret{fake-secret-id-b}'],
    });
  });

  it('keeps a secret text var with its stored type', () => {
    const packagePolicy = cloudtrailPackagePolicy();
    packagePolicy.inputs[0].streams[0].vars!.queue_url = {
      type: 'text',
      value: { isSecretRef: true, id: 'fake-secret-id-queue-url' },
    };

    expect(build(packagePolicy).inputs[0].streams[0].vars!.queue_url).toEqual({
      type: 'text',
      value: '$co.elastic.secret{fake-secret-id-queue-url}',
    });
  });

  it('copies a placeholder typed into a text var as a plain value', () => {
    const packagePolicy = cloudtrailPackagePolicy();
    packagePolicy.vars!.role_arn = { type: 'text', value: '$co.elastic.secret{fake-other-id}' };

    expect(build(packagePolicy).vars!.role_arn).toEqual({
      type: 'text',
      value: '$co.elastic.secret{fake-other-id}',
    });
  });

  it.each([
    ['the package policy namespace', 'custom', 'agent-ns', 'custom'],
    ['the agent policy namespace', '', 'agent-ns', 'agent-ns'],
    ['default', '', '', 'default'],
  ])('resolves the namespace to %s', (_name, packagePolicyNamespace, agentNamespace, expected) => {
    const packagePolicy = { ...cloudtrailPackagePolicy(), namespace: packagePolicyNamespace };

    expect(build(packagePolicy, { agentPolicy: { namespace: agentNamespace } }).namespace).toBe(
      expected
    );
  });

  it('writes a disabled package policy with its inputs', () => {
    const params = build({ ...cloudtrailPackagePolicy(), enabled: false });

    expect(params.enabled).toBe(false);
    expect(params.inputs).toEqual(fixtureParams.inputs);
  });

  describe('data_stream.type', () => {
    const withTypeVar = () => {
      const packagePolicy = cloudtrailPackagePolicy();
      packagePolicy.inputs[0].streams[0].vars!['data_stream.type'] = {
        type: 'text',
        value: 'metrics',
      };
      return packagePolicy;
    };
    const packageInfo = (vars: Array<{ name: string }>) =>
      ({
        name: 'aws',
        version: '3.9.0',
        policy_templates: [],
        data_streams: [{ type: 'logs', dataset: 'aws.cloudtrail', streams: [{ vars }] }],
      }) as unknown as PackageInfo;

    it('takes the data_stream.type var when the data stream declares it', () => {
      const params = build(withTypeVar(), {
        packageInfo: packageInfo([{ name: 'data_stream.type' }]),
      });

      expect(params.inputs[0].streams[0].data_stream).toEqual({
        type: 'metrics',
        dataset: 'aws.cloudtrail',
      });
    });

    it('keeps the stored type when the data stream does not declare the var', () => {
      const params = build(withTypeVar(), { packageInfo: packageInfo([]) });

      expect(params.inputs[0].streams[0].data_stream.type).toBe('logs');
    });
  });

  it('writes the global data tags as compilation does', () => {
    const packageInfo = {
      name: 'aws',
      version: '3.9.0',
      policy_templates: [
        {
          name: 'cloudtrail',
          deployment_modes: {
            agentless: {
              enabled: true,
              organization: 'fake-org',
              division: 'fake-division',
              team: 'fake-team',
            },
          },
        },
      ],
    } as unknown as PackageInfo;
    const ownershipTags = [
      { name: 'organization', value: 'fake-org' },
      { name: 'division', value: 'fake-division' },
      { name: 'team', value: 'fake-team' },
    ];
    const packagePolicy = {
      ...cloudtrailPackagePolicy(),
      global_data_tags: [...ownershipTags, { name: 'env', value: 'test' }],
    };
    const tagged = {
      packageInfo,
      agentPolicy: { global_data_tags: [...ownershipTags, { name: 'tier', value: 2 }] },
    };

    const taggedParams = build(packagePolicy, tagged);
    expect(taggedParams.global_data_tags).toEqual([
      { name: 'tier', value: 2 },
      { name: 'env', value: 'test' },
    ]);
    expect(agentlessParamsSchemaErrors(taggedParams)).toEqual([]);

    const untagged = { ...cloudtrailPackagePolicy(), global_data_tags: undefined };
    expect(build(untagged, { packageInfo }).global_data_tags).toBeUndefined();

    const excludedInputPolicy = structuredClone(packagePolicy);
    excludedInputPolicy.inputs[0] = {
      ...excludedInputPolicy.inputs[0],
      type: 'cloudbeat/cis_aws',
      enabled: true,
    };
    const excludedParams = build(excludedInputPolicy, tagged);
    expect(excludedParams.global_data_tags).toBeUndefined();
    expect(agentlessParamsSchemaErrors(excludedParams)).toEqual([]);
  });
});
