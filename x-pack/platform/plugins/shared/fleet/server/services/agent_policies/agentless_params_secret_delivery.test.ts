/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { PackagePolicy } from '../../types';

import { buildAgentlessParams } from './agentless_params';

// The params keep a placeholder for the secret var of a
// disabled input and of a disabled stream, which the compiled inputs leave out.
const SECRET_A = 'fake-secret-id-a-0001';
const SECRET_B = 'fake-secret-id-b-0001';
const SECRET_D = 'fake-secret-id-d-0001';
const placeholder = (id: string) => `$co.elastic.secret{${id}}`;

function packagePolicy(): PackagePolicy {
  return {
    id: 'pp-secret-delivery-0001',
    name: 'aws-1',
    namespace: 'default',
    enabled: true,
    supports_agentless: true,
    package: { name: 'aws', version: '3.9.0', title: 'AWS' },
    vars: {},
    secret_references: [{ id: SECRET_A }, { id: SECRET_B }, { id: SECRET_D }],
    inputs: [
      {
        type: 'aws-s3',
        policy_template: 'cloudtrail',
        enabled: true,
        streams: [
          {
            id: 'aws-s3-aws.cloudtrail-pp-secret-delivery-0001',
            enabled: true,
            data_stream: { type: 'logs', dataset: 'aws.cloudtrail' },
            vars: {
              secret_access_key: { type: 'password', value: { isSecretRef: true, id: SECRET_A } },
            },
          },
          {
            id: 'aws-s3-aws.guardduty-pp-secret-delivery-0001',
            enabled: false,
            data_stream: { type: 'logs', dataset: 'aws.guardduty' },
            vars: {
              session_token: { type: 'password', value: { isSecretRef: true, id: SECRET_D } },
            },
          },
        ],
      },
      {
        type: 'aws-cloudwatch',
        policy_template: 'cloudtrail',
        enabled: false,
        vars: { api_key: { type: 'password', value: { isSecretRef: true, id: SECRET_B } } },
        streams: [
          {
            id: 'aws-cloudwatch-aws.cloudtrail-pp-secret-delivery-0001',
            enabled: false,
            data_stream: { type: 'logs', dataset: 'aws.cloudtrail' },
            vars: {},
          },
        ],
      },
    ],
    revision: 1,
    policy_ids: ['policy-secret-delivery-0001'],
    created_at: '2026-12-17T09:00:00.000Z',
    created_by: 'fake-user',
    updated_at: '2026-12-17T09:00:00.000Z',
    updated_by: 'fake-user',
  } as PackagePolicy;
}

describe('agentless params secret delivery', () => {
  const params = buildAgentlessParams({
    agentPolicy: { id: 'policy-secret-delivery-0001', revision: 3, namespace: 'default' },
    packagePolicy: packagePolicy(),
    useOutput: 'default',
  });

  it('keeps the placeholder of the active secret A', () => {
    expect(params.inputs[0].streams[0].vars?.secret_access_key?.value).toBe(placeholder(SECRET_A));
  });

  it('keeps the placeholder of B, a secret of a disabled input only', () => {
    expect(params.inputs[1].enabled).toBe(false);
    expect(params.inputs[1].vars?.api_key?.value).toBe(placeholder(SECRET_B));
  });

  it('keeps the placeholder of D, a secret of a disabled stream of an enabled input', () => {
    expect(params.inputs[0].streams[1].enabled).toBe(false);
    expect(params.inputs[0].streams[1].vars?.session_token?.value).toBe(placeholder(SECRET_D));
  });
});
