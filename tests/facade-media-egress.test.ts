import { assertThrows } from '@std/assert';
import { setConfigForTests } from '#engine/config.ts';
import { outboundCheck } from '#engine/net/outbound-policy.ts';
import { UpstreamError } from '#engine/net/upstream-error.ts';
import { serverSchema } from '#engine/server/schema.ts';
import { openStore } from '#engine/store/index.ts';
import { tenantSchema } from '#engine/tenant/index.ts';

Deno.test('facade media egress excludes standardized NAT64 prefixes', async (t) => {
  const dir = await Deno.makeTempDir({ prefix: 'facade-media-egress-' });
  const store = await openStore({
    dir,
    library: './.native/libturso_ffi.so',
    checkpointlogbytes: 65536,
    maxopenfiles: 8,
    idleseconds: 300,
  }, { schemas: { server: serverSchema, tenant: tenantSchema } });
  try {
    const server = await store.server();
    const check = outboundCheck(server, 'location');
    await t.step('well-known prefix', () => {
      assertThrows(() => check('64:ff9b::'), UpstreamError);
    });
    await t.step('local-use prefix', () => {
      assertThrows(() => check('64:ff9b:1::'), UpstreamError);
    });
    await t.step('ordinary public IPv6 stays allowed', () => {
      check('2606:4700::');
    });
    await t.step('legacy push allowlist does not allow previews', () => {
      setConfigForTests({
        egress: { allowlist: [] },
        push: { allowlist: ['10.0.0.1/32'] },
      });
      try {
        for (const purpose of ['server', 'location', 'push'] as const) {
          outboundCheck(server, purpose)('10.0.0.1');
        }
        assertThrows(
          () => outboundCheck(server, 'preview')('10.0.0.1'),
          UpstreamError,
        );
      } finally {
        setConfigForTests({});
      }
    });
    await t.step(
      'configured mapped home CIDR still blocks preview despite its allowlist',
      () => {
        setConfigForTests({
          server: { role: 'facade' },
          facade: { homecidrs: ['::ffff:10.0.0.1/128'] },
          preview: { allowlist: ['10.0.0.0/8'] },
        });
        try {
          const preview = outboundCheck(server, 'preview');
          preview('::ffff:10.0.0.2');
          assertThrows(() => preview('::ffff:10.0.0.1'), UpstreamError);
        } finally {
          setConfigForTests({});
        }
      },
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});
