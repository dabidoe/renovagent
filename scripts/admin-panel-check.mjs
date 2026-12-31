// No production calls: isolate account and API state in a browser fixture.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { createServer } from 'vite';
const vite = await createServer({
  server: { host: '127.0.0.1', port: 8827, strictPort: true },
  logLevel: 'silent',
});
await vite.listen();
const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  for (const width of [1440, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    const page = await context.newPage();
    let auth = 'owner',
      writes = [],
      lookups = 0;
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/session') || path.endsWith('/auth/me'))
        return route.fulfill({
          json: {
            mode: 'account',
            signedIn: auth !== 'out',
            user:
              auth === 'out' ? undefined : { email: 'owner@example.test', guest: auth === 'guest' },
            providers: ['google'],
            muse: true,
            jev: false,
            render: false,
          },
        });
      if (path.endsWith('/admin/overview')) {
        lookups++;
        return route.fulfill({
          json: {
            ownerId: 'fixture-owner',
            projects: [
              {
                id: 'old',
                name: 'Existing project',
                createdAt: '2026-12-01T00:00:00Z',
                rooms: 2,
                designRevision: 1,
              },
            ],
          },
        });
      }
      if (path.endsWith('/admin/projects/organize')) {
        const b = route.request().postDataJSON();
        return route.fulfill({
          json: {
            name: b.privateName ?? 'Existing project',
            folder: b.folder ?? 'Personal',
            archived: b.archived ?? false,
          },
        });
      }
      if (path.endsWith('/admin/projects/start')) {
        writes.push(route.request().postDataJSON());
        return route.fulfill({ json: { projectId: 'new-project' } });
      }
      return route.fulfill({ status: 404, json: { message: 'Test fixture endpoint' } });
    });
    await page.goto('http://127.0.0.1:8827/#admin');
    await page.getByRole('heading', { name: 'Existing project' }).waitFor();
    assert.equal(
      await page.getByRole('link', { name: 'Design', exact: true }).getAttribute('href'),
      '#design/old/1',
    );
    await page.getByRole('searchbox', { name: 'Search projects' }).fill('nonexistent');
    assert.equal(await page.getByText('No matching projects.').isVisible(), true);
    await page.getByRole('searchbox', { name: 'Search projects' }).fill('');
    await page.getByRole('button', { name: 'Edit Existing project name and folder' }).click();
    await page.getByLabel('Folder name', { exact: true }).fill('Personal');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByText('Personal ·', { exact: false }).waitFor();
    await page.getByRole('button', { name: 'Archive Existing project' }).click();
    await page.getByRole('button', { name: 'Archive (1)', exact: true }).waitFor();
    assert.equal(await page.getByRole('heading', { name: 'Existing project' }).count(), 0);
    await page.getByRole('button', { name: 'Archive (1)', exact: true }).click();
    await page.getByRole('heading', { name: 'Existing project' }).waitFor();
    await page.getByRole('button', { name: 'Restore Existing project' }).click();
    await page.getByRole('button', { name: 'Active', exact: true }).click();
    await page.getByRole('heading', { name: 'Existing project' }).waitFor();

    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
    await page.getByRole('textbox', { name: 'Project name' }).fill('Fresh house');
    if (width === 1440)
      await page
        .getByRole('textbox', { name: 'What needs doing?' })
        .fill('Ceiling and flooring. No assumed quantities.');
    await page.getByRole('button', { name: 'Create private project' }).click();
    await page.waitForURL('**/#project/new-project/notebook');
    assert.equal(writes.length, 1);
    assert.equal(writes[0].ownerId, 'fixture-owner');
    assert.equal(writes[0].name, 'Fresh house');
    assert.equal(
      writes[0].brief,
      width === 1440
        ? 'Ceiling and flooring. No assumed quantities.'
        : 'Scope, measurements, materials and budget are not yet specified.',
    );
    auth = 'guest';
    await page.goto('http://127.0.0.1:8827/#admin');
    await page.reload();
    await page.getByRole('heading', { name: 'Sign in to manage projects' }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Create private project' }).count(), 0);
    assert.equal(lookups, 1);
    auth = 'out';
    await page.reload();
    await page.getByRole('heading', { name: 'Sign in to manage projects' }).waitFor();
    assert.equal(await page.getByRole('heading', { name: 'Existing project' }).count(), 0);
    assert.equal(lookups, 1);
    await context.close();
  }
  console.log(
    'Admin routing, owner project view, search, private create, mobile overflow and guest/signed-out gates passed.',
  );
} finally {
  await browser.close();
  await vite.close();
}
