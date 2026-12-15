/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

/**
 * The customer input of the one package policy of an agentless agent policy, written next to
 * `data` in its `.fleet-policies` docs so that a client can render the package
 * templates itself. Secret vars hold `$co.elastic.secret{<id>}` placeholders.
 */
export interface AgentlessParams {
  params_version: 1;
  /** Agent policy ID without a version suffix (`#<major.minor>`). */
  policy_id: string;
  revision: number;
  package_policy_id: string;
  enabled: boolean;
  package: { name: string; version: string };
  /** Effective namespace: package policy, else agent policy, else `default`. */
  namespace: string;
  vars?: AgentlessParamsVars;
  /** Copied as is so a client can refuse it. */
  condition?: string | null;
  /** Every input of the package policy, enabled or not. */
  inputs: AgentlessParamsInput[];
  /**
   * The tags that compilation adds to the inputs as `add_fields`: agent policy tags, then package
   * policy tags, without the agentless ownership tags. Absent when there are none.
   */
  global_data_tags?: Array<{ name: string; value: string | number }>;
  /** Copied as is so a client can refuse them. */
  overrides?: {
    package_policy?: Record<string, unknown> | null;
    agent_policy?: Record<string, unknown> | null;
  };
}

export interface AgentlessParamsVar {
  type?: string;
  value?: unknown;
  frozen?: boolean;
}

export type AgentlessParamsVars = Record<string, AgentlessParamsVar>;

export interface AgentlessParamsInput {
  /** ID of the saved-object input, never the compiled input ID. */
  id?: string;
  /** Registry input name of the saved-object input. */
  name?: string;
  type: string;
  policy_template?: string;
  enabled: boolean;
  /** Key in the policy `outputs`, as compiled into `use_output`. */
  use_output: string;
  vars?: AgentlessParamsVars;
  /** Copied as is so a client can refuse it. */
  config?: Record<string, unknown> | null;
  /** Copied as is so a client can refuse it. */
  condition?: string | null;
  /** Every stream of the input, enabled or not. */
  streams: AgentlessParamsStream[];
}

export interface AgentlessParamsStream {
  /** Saved stream ID, never an `id` a template renders. Becomes the config ID. */
  id: string;
  enabled: boolean;
  data_stream: { type: string; dataset: string };
  vars?: AgentlessParamsVars;
  /** Copied as is so a client can refuse it. */
  config?: Record<string, unknown> | null;
  /** Copied as is so a client can refuse it. */
  condition?: string | null;
}
