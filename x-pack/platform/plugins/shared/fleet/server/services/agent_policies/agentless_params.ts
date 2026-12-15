/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type {
  AgentlessParams,
  AgentlessParamsInput,
  AgentlessParamsStream,
  AgentlessParamsVars,
  PackagePolicyConfigRecord,
} from '../../../common/types';
import type {
  AgentPolicy,
  PackageInfo,
  PackagePolicy,
  PackagePolicyInput,
  PackagePolicyInputStream,
} from '../../types';
import {
  DATA_STREAM_TYPE_VAR_NAME,
  GLOBAL_DATA_TAG_EXCLUDED_INPUTS,
} from '../../../common/constants/epm';
import {
  dataStreamDeclaresTypeVar,
  getNormalizedDataStreams,
  packagePolicyInputAllowsUndefinedDataStreamType,
} from '../../../common/services';
import { toCompiledSecretRef } from '../secrets';

import { getPackagePolicyGlobalDataTags } from './package_policies_to_agent_inputs';

/**
 * The one package policy whose params are written next to `data` in the `.fleet-policies` docs
 * of the agent policy, or undefined when the agent policy gets no params: it is not agentless,
 * or it does not have exactly one package policy.
 */
export function getAgentlessParamsPackagePolicy(
  agentPolicy: Pick<AgentPolicy, 'supports_agentless' | 'package_policies'>
): PackagePolicy | undefined {
  if (agentPolicy.supports_agentless !== true) {
    return undefined;
  }
  const packagePolicies = (agentPolicy.package_policies ?? []) as PackagePolicy[];
  return packagePolicies.length === 1 ? packagePolicies[0] : undefined;
}

/**
 * Builds the params field by field from the package policy saved object. Secret vars become
 * `$co.elastic.secret{<id>}` placeholders, as in compiled inputs. `overrides`, `config` and
 * `condition` are copied as they are, so a client can refuse them.
 */
export function buildAgentlessParams({
  agentPolicy,
  packagePolicy,
  packageInfo,
  useOutput,
}: {
  agentPolicy: Pick<
    AgentPolicy,
    'id' | 'revision' | 'namespace' | 'overrides' | 'global_data_tags'
  >;
  packagePolicy: PackagePolicy;
  /** Same package info as compilation, to apply the `data_stream.type` var the same way. */
  packageInfo?: PackageInfo;
  /** The `use_output` that compilation gives every input of the package policy. */
  useOutput: string;
}): AgentlessParams {
  const overrides = {
    ...(packagePolicy.overrides !== undefined ? { package_policy: packagePolicy.overrides } : {}),
    ...(agentPolicy.overrides !== undefined ? { agent_policy: agentPolicy.overrides } : {}),
  };

  return {
    params_version: 1,
    policy_id: agentPolicy.id,
    revision: agentPolicy.revision,
    package_policy_id: packagePolicy.id,
    enabled: packagePolicy.enabled,
    // An empty string fails the contract schema, so a client refuses these params.
    package: {
      name: packagePolicy.package?.name ?? '',
      version: packagePolicy.package?.version ?? '',
    },
    namespace: packagePolicy.namespace || agentPolicy.namespace || 'default',
    ...optionalVars(packagePolicy.vars),
    ...(packagePolicy.condition !== undefined ? { condition: packagePolicy.condition } : {}),
    inputs: packagePolicy.inputs.map((input) => toParamsInput(input, useOutput, packageInfo)),
    ...optionalGlobalDataTags(agentPolicy, packagePolicy, packageInfo),
    ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
  };
}

/**
 * The tags that compilation adds to the inputs as `add_fields`. None when an enabled input has a
 * type that compilation never tags, so a client does not add them to that input either.
 */
function optionalGlobalDataTags(
  agentPolicy: Pick<AgentPolicy, 'global_data_tags'>,
  packagePolicy: PackagePolicy,
  packageInfo?: PackageInfo
): Pick<AgentlessParams, 'global_data_tags'> {
  const hasExcludedInput = packagePolicy.inputs.some(
    (input) => input.enabled && GLOBAL_DATA_TAG_EXCLUDED_INPUTS.has(input.type)
  );
  if (hasExcludedInput) {
    return {};
  }
  const tags = getPackagePolicyGlobalDataTags(
    agentPolicy.global_data_tags,
    packagePolicy,
    packageInfo
  );
  return tags.length > 0 ? { global_data_tags: tags } : {};
}

function toParamsInput(
  input: PackagePolicyInput,
  useOutput: string,
  packageInfo?: PackageInfo
): AgentlessParamsInput {
  const typeVarDataStreams =
    packageInfo && !packagePolicyInputAllowsUndefinedDataStreamType(packageInfo, input)
      ? getNormalizedDataStreams(packageInfo)
      : undefined;

  return {
    ...(input.id !== undefined ? { id: input.id } : {}),
    ...(input.name !== undefined ? { name: input.name } : {}),
    type: input.type,
    ...(input.policy_template !== undefined ? { policy_template: input.policy_template } : {}),
    enabled: input.enabled,
    use_output: useOutput,
    ...optionalVars(input.vars),
    ...(input.config !== undefined ? { config: input.config } : {}),
    ...(input.condition !== undefined ? { condition: input.condition } : {}),
    streams: input.streams.map((stream) => toParamsStream(stream, typeVarDataStreams)),
  };
}

function toParamsStream(
  stream: PackagePolicyInputStream,
  typeVarDataStreams?: ReturnType<typeof getNormalizedDataStreams>
): AgentlessParamsStream {
  return {
    id: stream.id,
    enabled: stream.enabled,
    data_stream: {
      // No stored type only for dynamic signal inputs: "" fails the contract schema.
      type: effectiveDataStreamType(stream, typeVarDataStreams) ?? '',
      dataset: stream.data_stream.dataset,
    },
    ...optionalVars(stream.vars),
    ...(stream.config !== undefined ? { config: stream.config } : {}),
    ...(stream.condition !== undefined ? { condition: stream.condition } : {}),
  };
}

/** The stream type as compilation writes it: a declared `data_stream.type` var wins. */
function effectiveDataStreamType(
  stream: PackagePolicyInputStream,
  typeVarDataStreams?: ReturnType<typeof getNormalizedDataStreams>
): string | undefined {
  const typeVar = stream.vars?.[DATA_STREAM_TYPE_VAR_NAME]?.value;
  const packageDataStream = typeVarDataStreams?.find(
    (dataStream) => dataStream.dataset === stream.data_stream.dataset
  );
  const typeVarDeclared =
    !typeVarDataStreams ||
    (packageDataStream !== undefined && dataStreamDeclaresTypeVar(packageDataStream));
  return typeVar && typeVarDeclared ? typeVar : stream.data_stream.type;
}

function optionalVars(vars?: PackagePolicyConfigRecord): { vars?: AgentlessParamsVars } {
  return vars !== undefined ? { vars: toParamsVars(vars) } : {};
}

function toParamsVars(vars: PackagePolicyConfigRecord): AgentlessParamsVars {
  return Object.fromEntries(
    Object.entries(vars).map(([name, { type, value, frozen }]) => [
      name,
      {
        ...(type !== undefined ? { type } : {}),
        ...(value !== undefined ? { value: toParamsValue(value) } : {}),
        ...(frozen !== undefined ? { frozen } : {}),
      },
    ])
  );
}

interface SecretRefValue {
  isSecretRef: true;
  id: string;
  ids?: string[];
}

const isSecretRef = (value: unknown): value is SecretRefValue =>
  typeof value === 'object' &&
  value !== null &&
  'isSecretRef' in value &&
  value.isSecretRef === true;

/** Same placeholders as `compileTemplate` writes for a secret var. */
function toParamsValue(value: unknown): unknown {
  if (!isSecretRef(value)) {
    return value;
  }
  return value.ids ? value.ids.map(toCompiledSecretRef) : toCompiledSecretRef(value.id);
}
