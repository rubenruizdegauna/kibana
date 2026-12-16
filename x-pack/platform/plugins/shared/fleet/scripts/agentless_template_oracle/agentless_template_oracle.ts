/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

/*
 * Compiles every stream template that a package offers in agentless with Fleet's own code, and
 * writes one JSON file per stream and var set: the vars, the meta vars, the template sources and
 * the compiled result. Another renderer can render the same templates with the same vars and
 * compare its results with these files.
 *
 *   node x-pack/platform/plugins/shared/fleet/scripts/agentless_template_oracle \
 *     --packages <integrations checkout>/packages --out <dir> [--package <name>] [--commit <sha>] \
 *     [--agent-version <version>]
 *
 * Two var sets per stream:
 * - defaults: the package policy that Fleet builds from the manifests (packageToPackagePolicy).
 * - samples: the defaults, with a sample value for every var that is empty, and every bool var
 *   flipped. Vars named data_stream.* keep their default.
 *
 * Each var set is compiled without an agent version, as when Fleet saves the package policy. When
 * a template of the package reads `_meta.agent.version`, Fleet compiles again with the version of
 * the agent when it builds the agent policy (recompileInputsWithAgentVersion); the script then
 * also compiles each var set with --agent-version (default 9.6.0), and writes it as a second
 * file with `agent_version` set.
 *
 * Each file also holds the vars of each level (package, input, stream) as Fleet stores them, with
 * the manifest definitions of that level, so that a test can build the params and the package
 * manifests of the stream.
 *
 * The stream is compiled with _compilePackagePolicyInputs, the function Fleet runs when it saves
 * a package policy. The vars written to the file are the ones _compilePackageStream gives to
 * compileTemplate; `self_check` says whether compileTemplate with those vars gives the same result.
 * Errors are written as the name of the error class only: messages can quote values.
 */

import { execSync } from 'child_process';
import fs from 'fs';
import path from 'path';

import { isEqual } from 'lodash';
import { parse } from 'yaml';
import yargs from 'yargs/yargs';
import type { Logger } from '@kbn/core/server';

import type {
  ArchivePackage,
  NewPackagePolicy,
  NewPackagePolicyInput,
  PackageInfo,
  PackagePolicyAssetsMap,
  PackagePolicyConfigRecord,
  PackagePolicyInput,
  RegistryVarsEntry,
} from '../../common/types';
import { packageToPackagePolicy } from '../../common/services/package_to_package_policy';
import {
  getNormalizedDataStreams,
  getNormalizedInputs,
} from '../../common/services/policy_template';
import { appContextService } from '../../server/services/app_context';
import {
  compileTemplate,
  getMetaVariables,
  mergeCompiledTemplates,
} from '../../server/services/epm/agent/agent';
import { _generatePackageInfoFromPaths } from '../../server/services/epm/archive/parse';
import {
  _compilePackagePolicyInputs,
  _getAssetForTemplatePath,
  withYamlSecretVarTypes,
} from '../../server/services/package_policy';
import { getInputsWithIds } from '../../server/services/package_policies/get_input_with_ids';
import { hasAgentVersionConditionInInputTemplate } from '../../server/services/utils/version_specific_policies';

const PACKAGE_POLICY_ID = 'pp-oracle';
const AGENT_POLICY_ID = 'ap-oracle';
const VAR_SETS = ['defaults', 'samples'] as const;
type VarSet = (typeof VAR_SETS)[number];

interface LevelVars {
  vars?: PackagePolicyConfigRecord;
  manifest: Array<
    Pick<RegistryVarsEntry, 'name' | 'type' | 'multi' | 'required' | 'secret' | 'default'>
  >;
}

interface TemplateFile {
  path: string;
  source: string;
}

interface Case {
  package: { name: string; title: string; version: string; type: string };
  policy_template: string;
  input: { type: string; name?: string; id: string };
  stream: {
    id: string;
    data_stream: { type: string; dataset: string };
    path: string;
    input: string;
  };
  var_set: VarSet;
  agent_version?: string;
  levels: { package: LevelVars; input: LevelVars; stream: LevelVars };
  vars: PackagePolicyConfigRecord;
  meta: ReturnType<typeof getMetaVariables>;
  templates: TemplateFile[];
  result?: Record<string, unknown>;
  error?: string;
  self_check: 'same' | 'different';
}

interface Summary {
  integrations_commit: string;
  kibana_commit: string;
  kibana_dirty: boolean;
  agent_version: string;
  packages_read: number;
  agentless_packages: number;
  package_errors: Array<{ package: string; error: string }>;
  cases: number;
  compiled: number;
  failed: number;
  self_check_different: number;
  files: string[];
}

// Log lines of Fleet code can quote template output; the script keeps only the count of warnings.
let warnings = 0;
const quietLogger = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {
    warnings++;
  },
  error: () => {
    warnings++;
  },
  fatal: () => {
    warnings++;
  },
  log: () => {},
  isLevelEnabled: () => false,
  get: () => quietLogger,
} as unknown as Logger;

export async function run() {
  const argv = yargs(process.argv.slice(2))
    .option('packages', { type: 'string', demandOption: true })
    .option('out', { type: 'string', demandOption: true })
    .option('package', { type: 'string' })
    .option('commit', { type: 'string', default: '' })
    .option('agent-version', { type: 'string', default: '9.6.0' })
    .strict().argv as {
    packages: string;
    out: string;
    package?: string;
    commit: string;
    'agent-version': string;
  };

  (appContextService as unknown as { logger: Logger }).logger = quietLogger;

  const packagesDir = path.resolve(argv.packages);
  const outDir = path.resolve(argv.out);
  fs.mkdirSync(outDir, { recursive: true });

  const summary: Summary = {
    integrations_commit: argv.commit,
    kibana_commit: execSync('git rev-parse HEAD', { cwd: __dirname }).toString().trim(),
    kibana_dirty: execSync('git status --porcelain .', { cwd: __dirname }).toString().trim() !== '',
    agent_version: argv['agent-version'],
    packages_read: 0,
    agentless_packages: 0,
    package_errors: [],
    cases: 0,
    compiled: 0,
    failed: 0,
    self_check_different: 0,
    files: [],
  };

  const names = fs
    .readdirSync(packagesDir)
    .filter((name) => !argv.package || name === argv.package)
    .sort();
  for (const name of names) {
    const pkgDir = path.join(packagesDir, name);
    const manifestPath = path.join(pkgDir, 'manifest.yml');
    if (!fs.existsSync(manifestPath)) continue;
    summary.packages_read++;

    const manifest = parse(fs.readFileSync(manifestPath, 'utf8'));
    const scope = agentlessScope(manifest);
    if (scope.size === 0) continue;
    summary.agentless_packages++;

    let cases: Case[];
    try {
      cases = await compilePackage(pkgDir, scope, argv['agent-version']);
    } catch (e) {
      summary.package_errors.push({
        package: name,
        error: e.constructor?.name ?? 'Error',
      });
      continue;
    }
    for (const c of cases) {
      const base = `${c.policy_template}.${c.input.name ?? c.input.type}.${
        c.stream.data_stream.dataset
      }`;
      const suffix = c.agent_version ? `.agent-${c.agent_version}` : '';
      const file = path.join(
        c.package.name,
        `${base.replace(/[^\w.-]/g, '_')}.${c.var_set}${suffix}.json`
      );
      if (summary.files.includes(file)) {
        throw new Error(`two cases have the file name ${file}`);
      }
      fs.mkdirSync(path.join(outDir, c.package.name), { recursive: true });
      fs.writeFileSync(path.join(outDir, file), JSON.stringify(c, null, 2) + '\n');
      summary.files.push(file);
      summary.cases++;
      if (c.error) summary.failed++;
      else summary.compiled++;
      if (c.self_check !== 'same') summary.self_check_different++;
    }
  }

  fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  process.stdout.write(
    `agentless_template_oracle: ${summary.packages_read} packages read, ${summary.agentless_packages} with agentless, ` +
      `${summary.cases} cases (${summary.compiled} compiled, ${summary.failed} failed), ` +
      `${summary.self_check_different} self-check differences, ${summary.package_errors.length} package errors, ` +
      `${warnings} Fleet warnings\n`
  );
}

/**
 * The inputs a package offers in agentless, as `<policy template>/<input name or type>`: the inputs
 * of each policy template with `deployment_modes.agentless.enabled: true`, except an input whose own
 * `deployment_modes` list leaves out `agentless`.
 */
function agentlessScope(manifest: any): Set<string> {
  const scope = new Set<string>();
  for (const pt of manifest?.policy_templates ?? []) {
    if (pt?.deployment_modes?.agentless?.enabled !== true) continue;
    if (manifest.type === 'input') {
      scope.add(`${pt.name}/${pt.input}`);
      continue;
    }
    for (const input of pt.inputs ?? []) {
      const modes = input.deployment_modes;
      if (Array.isArray(modes) && !modes.includes('agentless')) continue;
      scope.add(`${pt.name}/${input.name ?? input.type}`);
    }
  }
  return scope;
}

/** The files of a package source directory that a built package holds: no `_dev` directories. */
function listFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === '_dev') return [];
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? listFiles(full) : [full];
  });
}

/**
 * A file as `elastic-package build` puts it in the package: `<name>.link` holds the path of the
 * linked file, relative to the link, and a checksum; the built package has `<name>` with the
 * content of the linked file.
 */
function readAsBuilt(file: string): { name: string; content: Buffer } {
  if (!file.endsWith('.link')) {
    return { name: file, content: fs.readFileSync(file) };
  }
  const [target] = fs.readFileSync(file, 'utf8').trim().split(/\s+/);
  return {
    name: file.slice(0, -'.link'.length),
    content: fs.readFileSync(path.resolve(path.dirname(file), target)),
  };
}

async function compilePackage(
  pkgDir: string,
  scope: Set<string>,
  agentVersion: string
): Promise<Case[]> {
  const files = listFiles(pkgDir);
  const archive: ArchivePackage = await _generatePackageInfoFromPaths(files, pkgDir);
  const pkgInfo = archive as unknown as PackageInfo;
  const basePath = `${pkgInfo.name}-${pkgInfo.version}`;
  const assetsMap = new Map(
    files.map((file) => {
      const { name, content } = readAsBuilt(file);
      return [`${basePath}/${path.relative(pkgDir, name).split(path.sep).join('/')}`, content];
    })
  ) as PackagePolicyAssetsMap;

  const base = packageToPackagePolicy(pkgInfo, AGENT_POLICY_ID, 'default');
  const cases: Case[] = [];
  for (const input of base.inputs) {
    const inputName = input.name ?? input.type;
    if (!scope.has(`${input.policy_template}/${inputName}`)) continue;
    for (let i = 0; i < input.streams.length; i++) {
      for (const varSet of VAR_SETS) {
        cases.push(compileStream(pkgInfo, assetsMap, base, input, i, varSet));
        if (hasAgentVersionConditionInInputTemplate(assetsMap)) {
          cases.push(compileStream(pkgInfo, assetsMap, base, input, i, varSet, agentVersion));
        }
      }
    }
  }
  return cases;
}

function compileStream(
  pkgInfo: PackageInfo,
  assetsMap: PackagePolicyAssetsMap,
  base: NewPackagePolicy,
  baseInput: NewPackagePolicyInput,
  streamIndex: number,
  varSet: VarSet,
  agentVersion?: string
): Case {
  const policyTemplate = pkgInfo.policy_templates!.find(
    (pt) => pt.name === baseInput.policy_template
  )!;
  const packageInput = getNormalizedInputs(policyTemplate).find(
    (pi) => (pi.name ?? pi.type) === (baseInput.name ?? baseInput.type)
  );
  const baseStream = baseInput.streams[streamIndex];
  const dataStream = getNormalizedDataStreams(pkgInfo).find(
    (ds) => ds.dataset === baseStream.data_stream.dataset
  )!;
  const streamFromPkg = (dataStream.streams ?? []).find(
    (s) => s.input === (baseInput.name ?? baseInput.type)
  )!;

  const packageVars = withVarSet(base.vars, pkgInfo.vars, varSet);
  const input: NewPackagePolicyInput = {
    ...baseInput,
    enabled: true,
    vars: withVarSet(baseInput.vars, packageInput?.vars, varSet),
    streams: [
      {
        ...baseStream,
        enabled: true,
        vars: withVarSet(baseStream.vars, streamFromPkg.vars, varSet),
      },
    ],
  };
  const [inputWithIds] = getInputsWithIds(
    { ...base, vars: packageVars, inputs: [input] },
    PACKAGE_POLICY_ID,
    false,
    pkgInfo
  ) as PackagePolicyInput[];
  const stream = inputWithIds.streams[0];

  // The vars _compilePackageStream gives to compileTemplate.
  const vars = withYamlSecretVarTypes(
    Object.assign({}, packageVars, inputWithIds.vars, stream.vars),
    pkgInfo.vars,
    packageInput?.vars,
    streamFromPkg.vars
  );
  if (!vars['data_stream.dataset']) {
    vars['data_stream.dataset'] = {
      value: stream.data_stream.dataset,
      type: 'text',
    };
  }
  const meta = getMetaVariables(pkgInfo, inputWithIds, stream, agentVersion);

  const templatePaths = streamFromPkg.template_paths?.length
    ? streamFromPkg.template_paths
    : [streamFromPkg.template_path ?? 'stream.yml.hbs'];
  const templates = templatePaths.map((tp) => {
    const asset = _getAssetForTemplatePath(pkgInfo, assetsMap, dataStream.path, tp);
    return { path: tp, source: asset?.buffer?.toString() ?? '' };
  });

  const c: Case = {
    package: {
      name: pkgInfo.name,
      title: pkgInfo.title,
      version: pkgInfo.version,
      type: pkgInfo.type ?? 'integration',
    },
    policy_template: baseInput.policy_template ?? '',
    input: {
      type: inputWithIds.type,
      ...(inputWithIds.name ? { name: inputWithIds.name } : {}),
      id: inputWithIds.id,
    },
    stream: {
      id: stream.id,
      data_stream: stream.data_stream,
      path: dataStream.path,
      input: streamFromPkg.input,
    },
    var_set: varSet,
    ...(agentVersion ? { agent_version: agentVersion } : {}),
    levels: {
      package: { vars: packageVars, manifest: manifestVars(pkgInfo.vars) },
      input: { vars: inputWithIds.vars, manifest: manifestVars(packageInput?.vars) },
      stream: { vars: stream.vars, manifest: manifestVars(streamFromPkg.vars) },
    },
    vars,
    meta,
    templates,
    self_check: 'same',
  };

  let fleetError: string | undefined;
  try {
    const [compiled] = _compilePackagePolicyInputs(
      pkgInfo,
      packageVars,
      [inputWithIds],
      assetsMap,
      agentVersion
    );
    c.result = compiled.streams[0].compiled_stream;
  } catch (e) {
    fleetError = e.constructor?.name ?? 'Error';
    c.error = fleetError;
  }

  // compileTemplate alone, with the vars of the file, must give the same result.
  try {
    const direct = templates.reduce<Record<string, unknown>>(
      (acc, t) => mergeCompiledTemplates(acc, compileTemplate(vars, meta, t.source)),
      {}
    );
    if (fleetError || !isEqual(direct, c.result)) c.self_check = 'different';
  } catch (e) {
    if (!fleetError) c.self_check = 'different';
  }
  return c;
}

function manifestVars(definitions: RegistryVarsEntry[] | undefined): LevelVars['manifest'] {
  return (definitions ?? []).map(({ name, type, multi, required, secret, default: d }) => ({
    name,
    type,
    multi,
    required,
    secret,
    default: d,
  }));
}

/** The var records of one level for a var set. */
function withVarSet(
  record: PackagePolicyConfigRecord | undefined,
  definitions: RegistryVarsEntry[] | undefined,
  varSet: VarSet
): PackagePolicyConfigRecord | undefined {
  if (!record || varSet === 'defaults') return record;
  const out: PackagePolicyConfigRecord = {};
  for (const [name, entry] of Object.entries(record)) {
    const def = definitions?.find((d) => d.name === name);
    out[name] =
      def && !name.startsWith('data_stream.')
        ? { ...entry, value: sample(def, entry.value) }
        : entry;
  }
  return out;
}

function isEmptyValue(value: unknown, type: string | undefined): boolean {
  if (value === undefined || value === null || value === '') return true;
  if (Array.isArray(value)) return value.length === 0;
  if (type === 'yaml' && typeof value === 'string') {
    try {
      const parsed = parse(value);
      return parsed === null || parsed === undefined;
    } catch {
      return false;
    }
  }
  return false;
}

const LIST_YAML_NAME = /processors|selectors|buckets|parsers|containers|rules/;

/** The value of a var in the samples set. */
function sample(def: RegistryVarsEntry, value: unknown): unknown {
  if (def.type === 'bool') return def.multi ? value : value !== true;
  if (!isEmptyValue(value, def.type)) return value;
  const one = (n: number): unknown => {
    const suffix = n === 0 ? def.name : `${def.name}-${n}`;
    switch (def.type) {
      case 'integer':
        return 42 + n;
      case 'password':
        return `sample-secret-${suffix}`;
      case 'textarea':
        return `sample line 1 ${suffix}\nsample line 2`;
      case 'url':
        return `https://sample.example.com/${suffix}`;
      case 'email':
        return 'sample@example.com';
      case 'duration':
        return `${30 + n}s`;
      case 'select':
        return def.options?.[0]?.value ?? `sample-${suffix}`;
      case 'yaml': {
        const defaultIsList =
          typeof def.default === 'string' && Array.isArray(safeParse(def.default));
        return defaultIsList || LIST_YAML_NAME.test(def.name)
          ? `- add_fields:\n    target: sample\n    fields:\n      name: ${suffix}\n`
          : `sample_key: sample-${suffix}\n`;
      }
      default:
        return `sample-${suffix}`;
    }
  };
  return def.multi && def.type !== 'yaml' ? [one(0), one(1)] : one(0);
}

function safeParse(text: string): unknown {
  try {
    return parse(text);
  } catch {
    return undefined;
  }
}
