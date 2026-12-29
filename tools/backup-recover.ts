import { resolve } from '@std/path';
import { parseRecoveryKit } from '#engine/backup/automated/kit.ts';
import {
  inspectBackupDestination,
  type RecoveryWriterEpoch,
  runPracticeRestore,
  runReplacementRestore,
} from '#engine/backup/automated/recovery.ts';
import {
  createDestinationAdapter,
  type DestinationRecord,
  type DestinationTarget,
} from '#engine/backup/automated/state.ts';
import { cliArgs, runCli } from '#root/tools/admin-client.ts';

const valueOptions = new Set([
  '--candidate',
  '--destination',
  '--destination-config',
  '--kit',
  '--point',
  '--retention-dir',
  '--retired-keys',
  '--state-dir',
  '--target',
]);
const flagOptions = new Set([
  '--fenced',
  '--replace',
  '--restore-managed-https-keys',
]);

const usage = `usage:
  communico backup-recover inspect (--destination <root> | --destination-config <json>) --kit <kit.json> [--point <id>] [--retired-keys <json>]
  communico backup-recover practice (--destination <root> | --destination-config <json>) --kit <kit.json> --candidate <empty-dir> [--point <id>] [--retired-keys <json>] [--restore-managed-https-keys]
  communico backup-recover restore (--destination <root> | --destination-config <json>) --kit <kit.json> --target <dir> --replace --fenced [--point <id>] [--state-dir <dir>] [--retention-dir <dir>] [--retired-keys <json>] [--restore-managed-https-keys]

Destination config JSON is a DestinationTarget (local, smb, nfs, s3, webdav or sftp), or a DestinationRecord containing one. Retired keys JSON is an array of public keys or recovery epoch objects.`;

type ParsedArgs = {
  action: string;
  values: Map<string, string>;
  flags: Set<string>;
};

function parseArgs(args: string[]): ParsedArgs {
  if (args.length === 0 || args[0].startsWith('--')) throw new Error(usage);
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let index = 1; index < args.length; index++) {
    const argument = args[index];
    if (flagOptions.has(argument)) {
      if (flags.has(argument)) throw new Error('duplicate option: ' + argument);
      flags.add(argument);
      continue;
    }
    if (!valueOptions.has(argument)) {
      throw new Error('unknown option: ' + argument);
    }
    const value = args[++index];
    if (value === undefined || values.has(argument)) {
      throw new Error('option requires one unique value: ' + argument);
    }
    values.set(argument, value);
  }
  return { action: args[0], values, flags };
}

function assertAllowedOptions(
  parsed: ParsedArgs,
  allowedValues: readonly string[],
  allowedFlags: readonly string[] = [],
): void {
  for (const option of parsed.values.keys()) {
    if (!allowedValues.includes(option)) {
      throw new Error(option + ' is not valid for ' + parsed.action);
    }
  }
  for (const option of parsed.flags) {
    if (!allowedFlags.includes(option)) {
      throw new Error(option + ' is not valid for ' + parsed.action);
    }
  }
}

function required(parsed: ParsedArgs, option: string): string {
  const value = parsed.values.get(option);
  if (value === undefined || value.length === 0) {
    throw new Error('required option is missing: ' + option + '\n' + usage);
  }
  return value;
}

async function jsonFile(path: string): Promise<unknown> {
  const text = await Deno.readTextFile(path);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('invalid JSON file: ' + path);
  }
}

function destinationFromJson(
  value: unknown,
): DestinationTarget | DestinationRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('destination config must contain a JSON object');
  }
  const record = value as Record<string, unknown>;
  if ('target' in record) return value as DestinationRecord;
  if (typeof record.kind !== 'string') {
    throw new Error('destination config requires a kind');
  }
  return value as DestinationTarget;
}

async function destinationAdapter(
  parsed: ParsedArgs,
  protectedRoots: readonly string[],
) {
  const local = parsed.values.get('--destination');
  const config = parsed.values.get('--destination-config');
  if ((local === undefined) === (config === undefined)) {
    throw new Error(
      'choose exactly one of --destination or --destination-config\n' + usage,
    );
  }
  const destination: DestinationTarget | DestinationRecord = local !== undefined
    ? {
      kind: 'local',
      root: resolve(local),
      expectedDev: null,
      sameMachineWarning: false,
    }
    : destinationFromJson(await jsonFile(config!));
  return createDestinationAdapter(destination, protectedRoots);
}

async function retiredKeys(parsed: ParsedArgs): Promise<{
  retiredEpochs?: RecoveryWriterEpoch[];
  retiredWriterPublicKeys?: string[];
}> {
  const path = parsed.values.get('--retired-keys');
  if (path === undefined) return {};
  const file = await jsonFile(path);
  const value =
    file !== null && typeof file === 'object' && !Array.isArray(file) &&
      'retiredEpochs' in file
      ? (file as { retiredEpochs: unknown }).retiredEpochs
      : file;
  if (!Array.isArray(value)) {
    throw new Error('retired keys JSON must contain an array');
  }
  if (value.every((entry) => typeof entry === 'string')) {
    return { retiredWriterPublicKeys: value as string[] };
  }
  const epochs = value.map((entry): RecoveryWriterEpoch => {
    if (
      entry === null || typeof entry !== 'object' || Array.isArray(entry) ||
      typeof (entry as RecoveryWriterEpoch).writerKeyId !== 'string' ||
      typeof (entry as RecoveryWriterEpoch).writerPublicKeyB64 !== 'string'
    ) {
      throw new Error('retired recovery epoch has invalid writer metadata');
    }
    return {
      writerKeyId: (entry as RecoveryWriterEpoch).writerKeyId,
      writerPublicKeyB64: (entry as RecoveryWriterEpoch).writerPublicKeyB64,
    };
  });
  return { retiredEpochs: epochs };
}

async function execute(args: string[]): Promise<void> {
  const parsed = parseArgs(args);
  const common = [
    '--destination',
    '--destination-config',
    '--kit',
    '--point',
    '--retired-keys',
  ];
  if (parsed.action === 'inspect') {
    assertAllowedOptions(parsed, common);
  } else if (parsed.action === 'practice') {
    assertAllowedOptions(
      parsed,
      [...common, '--candidate'],
      ['--restore-managed-https-keys'],
    );
  } else if (parsed.action === 'restore') {
    assertAllowedOptions(
      parsed,
      [...common, '--target', '--state-dir', '--retention-dir'],
      ['--replace', '--fenced', '--restore-managed-https-keys'],
    );
  } else {
    throw new Error(usage);
  }

  const kit = await parseRecoveryKit(
    await Deno.readTextFile(required(parsed, '--kit')),
  );
  const pointId = parsed.values.get('--point');
  const retired = await retiredKeys(parsed);
  if (parsed.action === 'inspect') {
    const adapter = await destinationAdapter(parsed, []);
    console.log(JSON.stringify(
      await inspectBackupDestination({
        adapter,
        kit,
        ...(pointId === undefined ? {} : { pointId }),
        ...retired,
      }),
    ));
    return;
  }
  if (parsed.action === 'practice') {
    const candidateDir = resolve(required(parsed, '--candidate'));
    const adapter = await destinationAdapter(parsed, [candidateDir]);
    console.log(JSON.stringify(
      await runPracticeRestore({
        adapter,
        kit,
        candidateDir,
        restoreManagedHttpsKeys: parsed.flags.has(
          '--restore-managed-https-keys',
        ),
        ...(pointId === undefined ? {} : { pointId }),
        ...retired,
      }),
    ));
    return;
  }

  if (!parsed.flags.has('--replace') || !parsed.flags.has('--fenced')) {
    throw new Error('restore requires both --replace and --fenced\n' + usage);
  }
  const targetDir = resolve(required(parsed, '--target'));
  const stateDir = parsed.values.has('--state-dir')
    ? resolve(parsed.values.get('--state-dir')!)
    : undefined;
  const retentionDir = parsed.values.has('--retention-dir')
    ? resolve(parsed.values.get('--retention-dir')!)
    : undefined;
  const protectedRoots = [
    targetDir,
    ...(stateDir === undefined ? [] : [stateDir]),
  ];
  const adapter = await destinationAdapter(parsed, protectedRoots);
  console.log(JSON.stringify(
    await runReplacementRestore({
      adapter,
      kit,
      targetDir,
      stateDir,
      retentionDir,
      replace: true,
      oldServerFenced: true,
      restoreManagedHttpsKeys: parsed.flags.has(
        '--restore-managed-https-keys',
      ),
      ...(pointId === undefined ? {} : { pointId }),
      ...retired,
    }),
  ));
}

export function command(args: string[]): Promise<void> {
  return runCli(async () => {
    try {
      await execute(args);
    } catch (error) {
      if (error instanceof Error && error.message === usage) {
        console.error(usage);
        Deno.exitCode = 2;
        return;
      }
      throw error;
    }
  });
}

if (import.meta.main) await command(cliArgs());
