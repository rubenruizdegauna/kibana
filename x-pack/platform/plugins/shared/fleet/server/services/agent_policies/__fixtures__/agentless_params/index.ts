/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

// The agentless params schemas and example docs.
import { Validator } from '@cfworker/json-schema';
import type { Schema } from '@cfworker/json-schema';

import agentlessParamsSchema from './agentless_params.schema.json';
import fleetPolicyDocSchema from './fleet_policy_doc.schema.json';
import fleetPolicyDoc from './fleet_policy_doc.json';
import fleetPolicyDocOverrides from './fleet_policy_doc_overrides.json';

export { fleetPolicyDoc, fleetPolicyDocOverrides };

// The schemas refer to each other by file name, so both need a base URI.
const BASE_URI = 'https://contract.example/';

const withId = (schema: object, fileName: string): Schema =>
  ({ ...schema, $id: `${BASE_URI}${fileName}` }) as Schema;

const docValidator = new Validator(
  withId(fleetPolicyDocSchema, 'fleet_policy_doc.schema.json'),
  '2020-12',
  false
);
docValidator.addSchema(withId(agentlessParamsSchema, 'agentless_params.schema.json'));

const paramsValidator = new Validator(
  withId(agentlessParamsSchema, 'agentless_params.schema.json'),
  '2020-12',
  false
);

/** The schema errors of a `.fleet-policies` doc of an agentless policy, as written to ES. */
export function fleetPolicyDocSchemaErrors(doc: unknown) {
  return docValidator.validate(JSON.parse(JSON.stringify(doc))).errors;
}

/** The schema errors of an `agentless_params` document, as written to ES. */
export function agentlessParamsSchemaErrors(params: unknown) {
  return paramsValidator.validate(JSON.parse(JSON.stringify(params))).errors;
}
