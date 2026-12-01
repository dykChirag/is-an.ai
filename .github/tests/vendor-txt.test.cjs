const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { createServer } = require('node:http');
const { spawn } = require('node:child_process');

// #69: only _vercel is looked up at the apex. _dmarc.{X} and other vendor
// names must be published under the subdomain, never merged into _{vendor}.is-an.ai.
const files = {
  '_dmarc.getcrag.json': 'v=DMARC1; p=none; rua=mailto:a@getcrag.is-an.ai',
  '_discord.xjn.json': 'dh=abc',
  '_vercel.getcrag.json': 'vc-domain-verify=getcrag.is-an.ai,1',
  '_vercel.blink.json': 'vc-domain-verify=blink.is-an.ai,2',
};
const soa = { name: 'is-an.ai.', type: 'SOA', ttl: 3600,
  records: [{ content: 'ns1.is-an.ai. hostmaster.is-an.ai. 2026092104 10800 3600 604800 300', disabled: false }] };
const stray = { name: '_dmarc.is-an.ai.', type: 'TXT', ttl: 300,
  records: [{ content: '"v=DMARC1; p=none; rua=mailto:a@getcrag.is-an.ai"', disabled: false }] };

for (const script of ['update-pdns-dns', 'sync-pdns-dns']) {
  test(`${script}: vendor TXT records outside _vercel stay under their subdomain`, async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'vendor-txt-'));
    let state = [soa, stray];
    const server = createServer(async (req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'PATCH') {
        let body = '';
        for await (const chunk of req) body += chunk;
        const next = new Map(state.map(r => [r.name + r.type, r]));
        for (const r of JSON.parse(body).rrsets) {
          if (r.changetype === 'DELETE') next.delete(r.name + r.type);
          else next.set(r.name + r.type, r);
        }
        state = [...next.values()];
      } else if (req.method === 'GET') {
        res.end(JSON.stringify({ rrsets: state }));
        return;
      }
      res.end('{}');
    });
    try {
      await mkdir(path.join(workspace, 'records'));
      for (const [file, value] of Object.entries(files)) {
        await writeFile(path.join(workspace, 'records', file),
          JSON.stringify({ owner: { email: 'x@example.com' }, record: [{ type: 'TXT', value }] }));
      }
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [path.join(__dirname, `../scripts/${script}.js`)], {
          env: { ...process.env, PDNS_API_URL: `http://127.0.0.1:${server.address().port}`, PDNS_API_KEY: 'test',
            PDNS_ZONE: 'is-an.ai.', GITHUB_WORKSPACE: workspace, DRY_RUN: 'false', MODIFIED_FILES: '', DELETED_FILES: '',
            ADDED_FILES: Object.keys(files).map(f => `records/${f}`).join('\n') },
        });
        let output = '';
        child.stdout.on('data', d => output += d);
        child.stderr.on('data', d => output += d);
        child.on('error', reject);
        child.on('exit', code => code === 0 ? resolve() : reject(new Error(output)));
      });
      const txt = name => state.find(r => r.name === name && r.type === 'TXT')?.records.map(r => r.content).sort();
      assert.deepEqual(txt('_dmarc.getcrag.is-an.ai.'), ['"v=DMARC1; p=none; rua=mailto:a@getcrag.is-an.ai"']);
      assert.deepEqual(txt('_discord.xjn.is-an.ai.'), ['"dh=abc"']);
      assert.equal(txt('_discord.is-an.ai.'), undefined);
      assert.deepEqual(txt('_vercel.is-an.ai.'),
        ['"vc-domain-verify=blink.is-an.ai,2"', '"vc-domain-verify=getcrag.is-an.ai,1"']);
      assert.equal(txt('_vercel.getcrag.is-an.ai.'), undefined);
      // The full sync removes the stray apex record; the incremental update must not touch it.
      assert.deepEqual(txt('_dmarc.is-an.ai.'), script === 'sync-pdns-dns' ? undefined : stray.records.map(r => r.content));
    } finally {
      await new Promise(resolve => server.close(resolve));
      await rm(workspace, { recursive: true, force: true });
    }
  });
}
