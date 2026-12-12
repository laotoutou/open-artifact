import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, expect } from '@playwright/test';

const socket = createServer();
await new Promise((resolve) => socket.listen(0, '127.0.0.1', resolve));
const { port } = socket.address();
await new Promise((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
const origin = `http://127.0.0.1:${port}`;
const dataDir = await mkdtemp(join(tmpdir(), 'oa-review-fixture-'));
const runtime = process.env.OPEN_ARTIFACT_TEST_RUNTIME;
const token = randomBytes(32).toString('hex');
const title = 'Recipient preview fixture';
const server = spawn(join(runtime, 'bin/open-artifact'), ['--app-dir', runtime], {
  env: {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    PUBLIC_URL: origin,
    DATA_DIR: dataDir,
    ARTIFACT_USERNAME: 'review-fixture-owner',
    ARTIFACT_PASSWORD: randomBytes(32).toString('hex'),
    ARTIFACT_API_TOKEN: token,
    ALLOW_OUTSIDE_REQUESTS: 'false',
  },
  stdio: 'ignore',
});
let spawnError;
server.on('error', (error) => { spawnError = error; });

async function owner(path, method = 'GET', body) {
  const response = await fetch(origin + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  assert.ok(response.ok, `Fixture API returned HTTP ${response.status}`);
  return response.status === 204 ? null : response.json();
}

async function ready() {
  for (let i = 0; i < 120; i++) {
    if (spawnError) throw spawnError;
    assert.equal(server.exitCode, null, 'Fixture server stopped before becoming ready');
    if (await fetch(origin + '/healthz').then((res) => res.ok, () => false)) return;
    await delay(100);
  }
  throw Error('Fixture server did not become ready');
}

let browser;
try {
  await ready();
  const artifact = await owner('/api/tools/create_artifact', 'POST', {
    title,
    source: `import { useArtifact } from '@artifact/sdk';
      export default function App() {
        const { actor, can_edit, state, action } = useArtifact();
        return <main><h1>Review fixture</h1><p>{actor.name}</p><p>{state.note}</p>
          <button disabled={!can_edit} onClick={() => action('save', {})}>Save choice</button></main>;
      }`,
    initial_state: { note: 'Synthetic saved choice' },
    actions: { save: { source: "return { note: 'Synthetic changed choice' };", input_schema: { type: 'object' } } },
  });
  const { artifact_id: artifactId } = artifact;
  const sharePath = `/api/artifacts/${artifactId}/shares`;
  const publicLink = await owner(`/api/artifacts/${artifactId}/sharing`, 'PATCH', { mode: 'public' });
  assert.equal(publicLink.can_edit, false);
  const plannedRecipient = await owner('/api/tools/create_share', 'POST', {
    artifact_id: artifactId, name: 'Planned reader', can_edit: false,
  });
  const testRecipient = await owner('/api/tools/create_share', 'POST', {
    artifact_id: artifactId, name: 'Test reader', can_edit: false,
  });
  browser = await chromium.launch();
  const ownerView = await (await browser.newContext()).newPage();
  await ownerView.goto(`${origin}/a/${artifactId}`);
  await expect(ownerView.getByLabel('Password', { exact: true })).toBeVisible();
  assert.equal(await ownerView.locator(`iframe[title="${title}"]`).count(), 0);

  const publicView = await (await browser.newContext()).newPage();
  await publicView.goto(new URL(publicLink.url, origin).href);
  const publicFrame = publicView.frameLocator(`iframe[title="${title}"]`);
  await expect(publicFrame.getByText('Synthetic saved choice', { exact: true })).toBeVisible();
  await expect(publicFrame.getByRole('button', { name: 'Save choice' })).toBeDisabled();
  assert.equal(await publicView.getByRole('button', { name: 'Share', exact: true }).count(), 0);

  const namedView = await (await browser.newContext()).newPage();
  await namedView.goto(new URL(testRecipient.invitation_url, origin).href);
  const namedFrame = namedView.frameLocator(`iframe[title="${title}"]`);
  await expect(namedFrame.getByText('Test reader', { exact: true })).toBeVisible();
  await expect(namedFrame.getByRole('button', { name: 'Save choice' })).toBeDisabled();
  await expect.poll(async () => {
    const { shares } = await owner(sharePath);
    return [plannedRecipient, testRecipient].map((recipient) =>
      shares.find((share) => share.share_id === recipient.share_id).open_count);
  }).toEqual([0, 1]);
  console.log(JSON.stringify({
    ownerLinkAskedForSignIn: true,
    publicLinkOpenedShowingSavedData: true,
    publicAndNamedReadOnlyControls: true,
    testRecipientOpened: true,
    plannedRecipientCount: 0,
    testRecipientCount: 1,
  }));
} catch (error) {
  console.error(`Recipient fixture failed: ${error.name}`);
  if (error.matcherResult) {
    console.error(`Browser assertion: ${error.matcherResult.name ?? 'expect'}`);
  }
  process.exitCode = 1;
} finally {
  await browser?.close();
  if (server.pid && server.exitCode === null && server.signalCode === null) {
    const exited = new Promise((resolve) => server.once('exit', resolve));
    server.kill('SIGTERM');
    await exited;
  }
  await rm(dataDir, { recursive: true, force: true });
}
