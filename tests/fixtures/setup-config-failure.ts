import { basename } from '@std/path';

function failInitialPublication() {
  const target = Deno.env.get('COMMUNICO_CONFIG');
  const link = Deno.linkSync;
  Deno.linkSync = (from, to) => {
    if (to === target) {
      Deno.linkSync = link;
      throw new Deno.errors.PermissionDenied(
        'fixture: initial publication failed',
      );
    }
    link(from, to);
  };
}

function failInlineReload() {
  const rename = Deno.renameSync;
  const read = Deno.readTextFileSync;
  let justPublished: string | URL | undefined;
  Deno.renameSync = (from, to) => {
    rename(from, to);
    if (basename(String(from)).startsWith('.communico-')) justPublished = to;
  };
  Deno.readTextFileSync = (path) => {
    if (path === justPublished) {
      Deno.renameSync = rename;
      Deno.readTextFileSync = read;
      throw new Deno.errors.PermissionDenied(
        'fixture: transient overlay read failure',
      );
    }
    return read(path);
  };
}

if (Deno.env.get('DENO_TEST_SETUP_FAILURE') === 'publication') {
  failInitialPublication();
} else failInlineReload();

await import('#root/main.ts');
