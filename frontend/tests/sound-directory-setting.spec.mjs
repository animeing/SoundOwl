import { test, expect } from '@playwright/test';
import { buildRouteUrl } from './layout-regression-config.mjs';
import {
  DEFAULT_SYNTHETIC_BACKEND_URL,
  installSyntheticFrontendConfigMock,
  installSyntheticNetworkMocks,
} from './layout-synthetic-mocks.mjs';
import { LAYOUT_WEBSOCKET_STATUS } from './mocks/layout-websocket/status.mjs';

const baseSettings = {
  db_ip_address: '127.0.0.1',
  db_name: 'sound',
  db_user: 'sound',
  db_pass: 'sound',
  sound_directory: '/music/saved',
  exclusionPaths: [],
  websocket_retry_count: 2,
  websocket_retry_interval: 2500,
};

/**
 * Build a status message whose values differ from the default one. The backend sends a status only when a value
 * changes, and Settings reads a list again only when the values for that list changed.
 * @param {{failures?:{step1:number,step2:number,latest:string|null},counts?:object,context?:object}} [changes]
 */
function changedStatus({ failures, counts, context } = {}) {
  const base = LAYOUT_WEBSOCKET_STATUS.context;
  return JSON.stringify({
    ...LAYOUT_WEBSOCKET_STATUS,
    context: {
      ...base,
      ...context,
      regist_data_count: { ...base.regist_data_count, ...counts },
      registration_failures: failures ?? base.registration_failures,
    },
  });
}

/** Failure summary as the backend sends it: counts and the newest update time. */
function failureSummary(step1, step2, latest) {
  return { step1, step2, latest };
}

async function openSettings(page, testInfo, directorySettings, failureResponse = null, analysisResponse = null) {
  const frontendUrl = testInfo.project.use.baseURL;
  await installSyntheticNetworkMocks(page, DEFAULT_SYNTHETIC_BACKEND_URL);
  await installSyntheticFrontendConfigMock(page, frontendUrl, DEFAULT_SYNTHETIC_BACKEND_URL);
  await page.route('**/api/get_setting', async (route) => {
    await route.fulfill({
      status: 200,
      headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json' },
      body: JSON.stringify({ ...baseSettings, ...directorySettings }),
    });
  });
  if (failureResponse) {
    await page.route('**/api/registration_failures*', async (route) => {
      const result = await failureResponse(new URL(route.request().url()));
      await route.fulfill({
        status: result.status || 200,
        headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json' },
        body: JSON.stringify(result.body || result),
      });
    });
  }
  if (analysisResponse) {
    await page.route('**/api/unanalysed_sounds*', async (route) => {
      const result = await analysisResponse(new URL(route.request().url()));
      await route.fulfill({
        status: result.status || 200,
        headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json' },
        body: JSON.stringify(result.body || result),
      });
    });
  }
  await page.goto(buildRouteUrl(frontendUrl, '/setting'), { waitUntil: 'domcontentloaded' });
}

/** Confirm that scrolling exposes the row inside its list, independent of page overlays. */
async function expectRowInsideScrollableList(row) {
  await expect.poll(() => row.evaluate((element) => {
    const rowBounds = element.getBoundingClientRect();
    const listBounds = element.parentElement.getBoundingClientRect();
    return rowBounds.top >= listBounds.top - 1 && rowBounds.bottom <= listBounds.bottom + 1;
  })).toBe(true);
}

test('Settings cards and status details share one content column', async ({ page }, testInfo) => {
  await openSettings(page, testInfo, { effective_sound_directory: '/music/saved', sound_directory_source: 'settings' });
  const [backend, status, columns, details] = await Promise.all([
    page.locator('.backend-card').boundingBox(),
    page.locator('.current-status-card').boundingBox(),
    page.locator('.settings-columns').boundingBox(),
    page.locator('.status-detail-panel').boundingBox(),
  ]);
  for (const box of [status, columns]) {
    expect(Math.abs(box.x - backend.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(box.width - backend.width)).toBeLessThanOrEqual(1);
  }
  expect(backend.x).toBeLessThanOrEqual(17);
  expect(backend.width).toBeGreaterThan(page.viewportSize().width - 34);
  expect(Math.abs(details.x - status.x - 16)).toBeLessThanOrEqual(1);
  expect(Math.abs(details.width - status.width + 32)).toBeLessThanOrEqual(1);
  const actionWidths = await page.locator('.settings-actions').evaluate((element) => ({
    visible: element.clientWidth,
    content: element.scrollWidth,
  }));
  expect(actionWidths.content).toBeLessThanOrEqual(actionWidths.visible);
  if (testInfo.project.name.includes('1920x1080') || testInfo.project.name.includes('320x667')) {
    await testInfo.attach('settings-rendered-layout', { body: await page.screenshot(), contentType: 'image/png' });
  }
});

test('long file paths stay on one line without expanding the Settings page', async ({ page }, testInfo) => {
  const longPath = `/music/${'nested-folder/'.repeat(80)}track.wav`;
  await openSettings(
    page,
    testInfo,
    { effective_sound_directory: '/music/saved', sound_directory_source: 'settings' },
    () => ({ counts: { step1: 1, step2: 0 }, total: 1, failures: [{ step: 1, target: longPath, reason: 'Could not read audio metadata.' }] }),
    () => ({ total: 1, sounds: [{ hash: 'long-path', title: 'Track with a long path', path: longPath }] }),
  );
  await page.locator('.status-detail-title').click();
  await expect(page.locator('.failure-name')).toHaveText('track.wav');
  for (const path of [page.locator('.failure-path .file-path-preview'), page.locator('.analysis-path .file-path-preview')]) {
    await expect(path).toHaveAttribute('title', longPath);
    const appearance = await path.evaluate((element) => ({
      whiteSpace: getComputedStyle(element).whiteSpace,
      textOverflow: getComputedStyle(element).textOverflow,
      visibleWidth: element.clientWidth,
      contentWidth: element.scrollWidth,
    }));
    expect(appearance.whiteSpace).toBe('nowrap');
    expect(appearance.textOverflow).toBe('ellipsis');
    expect(appearance.contentWidth).toBeGreaterThan(appearance.visibleWidth);
  }
  const revealFailurePath = page.locator('.failure-path').getByRole('button', { name: 'Show full path' });
  await expect(revealFailurePath).toBeVisible();
  await revealFailurePath.click();
  const fullPathDialog = page.getByRole('dialog', { name: 'Full file path' });
  await expect(fullPathDialog.locator('.file-path-full')).toHaveText(longPath);
  if (testInfo.project.name.includes('320x667')) {
    await testInfo.attach('full-file-path-dialog-rendered', { body: await page.screenshot(), contentType: 'image/png' });
  }
  await fullPathDialog.getByRole('button', { name: 'Close' }).click();
  await expect(fullPathDialog).toHaveCount(0);
  await expect(page.locator('.analysis-path').getByRole('button', { name: 'Show full path' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize().width);
});

test('Current Status leads to persisted Step1 and Step2 failures after revisiting Settings', async ({ page }, testInfo) => {
  let failures = [
    { step: 1, target: '/music/unreadable.wav', reason: 'Could not read audio metadata.', updatedAt: '2026-10-31T00:00:00Z' },
    { step: 2, target: '/music/quiet.wav', reason: 'Could not analyze audio loudness.', updatedAt: '2026-10-31T00:01:00Z' },
  ];
  await openSettings(page, testInfo, { effective_sound_directory: '/music/saved', sound_directory_source: 'settings' }, (url) => {
    const step = url.searchParams.get('step');
    const matching = failures.filter((failure) => step === 'all' || `step${failure.step}` === step);
    return {
      counts: { step1: failures.filter((failure) => failure.step === 1).length, step2: failures.filter((failure) => failure.step === 2).length },
      total: matching.length,
      failures: matching,
    };
  });
  await expect(page.getByText(/2 failed files recorded/)).toBeVisible();
  await expect(page.getByText('Needs attention')).toBeVisible();
  await page.locator('.status-detail-title').click();
  await expect(page.getByText('/music/unreadable.wav')).toBeVisible();
  await expect(page.getByText('/music/quiet.wav')).toBeVisible();
  const stageChip = page.locator('.failure-row .v-chip').first();
  const chipWidth = await stageChip.evaluate((element) => ({ visible: element.clientWidth, content: element.scrollWidth }));
  expect(chipWidth.content).toBeLessThanOrEqual(chipWidth.visible);
  const lastFailure = page.locator('.failure-row').last();
  await lastFailure.scrollIntoViewIfNeeded();
  await expect.poll(async () => {
    const scrollRegion = await page.getByRole('region', { name: 'Unresolved failure records' }).boundingBox();
    const row = await lastFailure.boundingBox();
    return Boolean(scrollRegion && row && row.y >= scrollRegion.y - 1 && row.y + row.height <= scrollRegion.y + scrollRegion.height + 1);
  }).toBe(true);
  const failureDetailsWidth = await page.locator('.registration-details').evaluate((element) => ({
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
  }));
  expect(failureDetailsWidth.scrollWidth).toBeLessThanOrEqual(failureDetailsWidth.clientWidth);
  if (testInfo.project.name.includes('1920x1080')) {
    await testInfo.attach('persistent-failures-detail', { body: await page.screenshot(), contentType: 'image/png' });
  }
  if (testInfo.project.name.includes('320x667')) {
    await testInfo.attach('persistent-failures-detail', { body: await page.screenshot(), contentType: 'image/png' });
  }
  await page.getByRole('button', { name: 'Step2 (1)' }).click();
  await expect(page.getByText('/music/quiet.wav')).toBeVisible();
  await expect(page.getByText("Already in the library: open the song's menu and choose Information update.")).toBeVisible();
  await expect(page.getByText('Not in the library: fix the file, then choose Sound Regist.')).toBeVisible();
  await expect(page.getByText('/music/unreadable.wav')).toHaveCount(0);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByText(/2 failed files recorded/)).toBeVisible();
  await page.locator('.status-detail-title').click();
  await expect(page.getByText('/music/unreadable.wav')).toBeVisible();
  failures = failures.filter((failure) => failure.step === 2);
  await page.getByRole('button', { name: 'Refresh failure records' }).click();
  await expect(page.getByText(/1 failed file recorded/)).toBeVisible();
  await expect(page.getByText('/music/unreadable.wav')).toHaveCount(0);
  await page.getByRole('button', { name: 'Step2 (1)' }).click();
  failures = [];
  await page.getByRole('button', { name: 'Refresh failure records' }).click();
  await expect(page.getByText(/no failed files recorded/i)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Recorded file failures (0)' })).toBeVisible();
  await expect(page.getByRole('group', { name: 'Filter failures by step' })).toHaveCount(0);
});

test('failure list API errors are shown in Detail and the status cue recovers on retry', async ({ page }, testInfo) => {
  let available = false;
  await openSettings(page, testInfo, { effective_sound_directory: '/music/saved', sound_directory_source: 'settings' }, () => available
    ? { counts: { step1: 0, step2: 0 }, total: 0, failures: [] }
    : { status: 503, body: { status: 'error' } });
  await expect(page.getByText(/Failed-file records could not be loaded/)).toBeVisible();
  await page.locator('.status-detail-title').click();
  await expect(page.getByRole('heading', { name: 'Recorded file failures', exact: true })).toBeVisible();
  await expect(page.getByRole('alert').getByText('Could not load failure records.')).toBeVisible();
  available = true;
  await page.getByRole('button', { name: 'Refresh failure records' }).click();
  await expect(page.getByText(/no failed files recorded/i)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Recorded file failures (0)' })).toBeVisible();
  await expect(page.getByText(/Failed-file records could not be loaded/)).toHaveCount(0);
});

test('empty failure history keeps its card beside analysis without guidance or filters', async ({ page }, testInfo) => {
  await openSettings(page, testInfo, { effective_sound_directory: '/music/saved', sound_directory_source: 'settings' }, () => ({
    counts: { step1: 0, step2: 0 }, total: 0, failures: [],
  }));
  await page.locator('.status-detail-title').click();
  await expect(page.getByText(/no failed files recorded/i)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Recorded file failures (0)' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Refresh failure records' })).toBeVisible();
  await expect(page.getByText('No unresolved failures recorded.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Outside Analysis Count (2)' })).toBeVisible();
  const failureCard = await page.locator('.failure-section').boundingBox();
  const analysisCard = await page.locator('.analysis-gap').boundingBox();
  expect(failureCard).not.toBeNull();
  expect(analysisCard).not.toBeNull();
  if (page.viewportSize().width > 900) {
    expect(Math.abs(failureCard.y - analysisCard.y)).toBeLessThanOrEqual(1);
    expect(failureCard.x + failureCard.width).toBeLessThan(analysisCard.x);
  }
  await expect(page.getByText('Reload checks saved history; it does not retry registration.')).toHaveCount(0);
  await expect(page.getByRole('group', { name: 'Filter failures by step' })).toHaveCount(0);
  await expect(page.getByText('After fixing a file')).toHaveCount(0);
  const details = page.locator('.registration-details');
  const dimensions = await details.evaluate((element) => ({
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
  }));
  expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.clientWidth);
  if (testInfo.project.name.includes('1920x1080') || testInfo.project.name.includes('320x667')) {
    if (testInfo.project.name.includes('320x667')) {
      await page.getByRole('heading', { name: 'Outside Analysis Count (2)' }).scrollIntoViewIfNeeded();
    }
    await testInfo.attach('empty-registration-detail', { body: await page.screenshot(), contentType: 'image/png' });
  }
});

test('Analysis/Sound Count gap identifies older sounds even when failure history is empty', async ({ page }, testInfo) => {
  if (testInfo.project.name.includes('1920x1080')) await page.setViewportSize({ width: 1894, height: 760 });
  await openSettings(page, testInfo, { effective_sound_directory: '/music/saved', sound_directory_source: 'settings' }, () => ({
    counts: { step1: 0, step2: 0 }, total: 0, failures: [],
  }));
  await expect(page.getByText(/2 sounds outside Analysis Count · no failed files recorded/)).toBeVisible();
  await expect(page.getByText('Count differs', { exact: true })).toBeVisible();
  await page.locator('.status-detail-title').click();
  await expect(page.getByText('Current Status', { exact: true })).toBeInViewport();
  await expect.poll(async () => (await page.locator('.status-detail-panel').boundingBox())?.y).toBeGreaterThanOrEqual(80);
  await expect.poll(async () => (await page.locator('.status-detail-panel').boundingBox())?.y).toBeLessThan(200);
  await expect(page.locator('.status-detail-title')).toContainText('Registration and analysis');
  await expect(page.getByRole('heading', { name: 'Recorded file failures (0)' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Outside Analysis Count (2)' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Search all' })).toHaveCount(0);
  await expect(page.getByText('Unanalysed track one')).toBeVisible();
  await expect(page.getByText('/music/unanalysed-2.wav')).toBeVisible();
  const details = page.getByRole('region', { name: 'Registration and analysis details' });
  const detailSize = await details.evaluate((element) => ({ height: element.clientHeight, contentHeight: element.scrollHeight }));
  expect(detailSize.contentHeight).toBeLessThanOrEqual(detailSize.height + 1);
  if (testInfo.project.name.includes('1920x1080') || testInfo.project.name.includes('320x667')) {
    await testInfo.attach('analysis-gap-detail-top', { body: await page.screenshot(), contentType: 'image/png' });
  }
  await page.locator('.analysis-row').last().scrollIntoViewIfNeeded();
  await expect(page.locator('.analysis-row').last()).toBeInViewport();
  const analysisWidth = await page.locator('.analysis-gap').evaluate((element) => ({
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
  }));
  expect(analysisWidth.scrollWidth).toBeLessThanOrEqual(analysisWidth.clientWidth);
  if (testInfo.project.name.includes('1920x1080') || testInfo.project.name.includes('320x667')) {
    await testInfo.attach('analysis-gap-detail-bottom', { body: await page.screenshot(), contentType: 'image/png' });
  }
});

test('a count gap with an empty list explains the mismatch and can be refreshed', async ({ page }, testInfo) => {
  let soundsAvailable = false;
  await openSettings(page, testInfo, { effective_sound_directory: '/music/saved', sound_directory_source: 'settings' }, null, () => soundsAvailable
    ? { total: 2, sounds: [
      { hash: 'one', title: 'Found track one', path: '/music/one.wav' },
      { hash: 'two', title: 'Found track two', path: '/music/two.wav' },
    ] }
    : { total: 0, sounds: [] });
  await page.locator('.status-detail-title').click();
  await expect(page.getByText('Analysis Count differs, but no matching sounds were returned.')).toBeVisible();
  soundsAvailable = true;
  await page.getByRole('button', { name: 'Refresh results' }).click();
  await expect(page.getByRole('heading', { name: 'Outside Analysis Count (2)' })).toBeVisible();
  await expect(page.getByText('Found track one')).toBeVisible();
  await expect(page.getByText('Analysis Count differs, but no matching sounds were returned.')).toHaveCount(0);
});

test('reopening Detail keeps the loaded failure records in place while they are checked again', async ({ page }, testInfo) => {
  let holdNextLookup = false;
  let releaseLookup;
  let signalLookupStarted;
  let soundsAvailable = false;
  await openSettings(page, testInfo, { effective_sound_directory: '/music/saved', sound_directory_source: 'settings' }, async () => {
    if (holdNextLookup) {
      holdNextLookup = false;
      signalLookupStarted();
      await new Promise((resolve) => { releaseLookup = resolve; });
    }
    return { counts: { step1: 0, step2: 0 }, total: 0, failures: [] };
  }, () => soundsAvailable
    ? { total: 2, sounds: [
      { hash: 'one', title: 'Found track one', path: '/music/one.wav' },
      { hash: 'two', title: 'Found track two', path: '/music/two.wav' },
    ] }
    : { total: 0, sounds: [] });
  await expect(page.getByText(/no failed files recorded/)).toBeVisible();
  const lookupStarted = new Promise((resolve) => { signalLookupStarted = resolve; });
  holdNextLookup = true;
  await page.locator('.status-detail-title').click();
  await lookupStarted;
  const refreshButton = page.getByRole('button', { name: 'Refresh results' });
  await expect(refreshButton).toBeVisible();
  await expect(page.getByText('No unresolved failures recorded.')).toBeVisible();
  await expect(page.getByText('Loading failure details…')).toHaveCount(0);
  const before = await refreshButton.boundingBox();
  const lookupFinished = page.waitForResponse((response) => response.url().includes('/api/registration_failures'));
  releaseLookup();
  await lookupFinished;
  await expect(page.getByText('No unresolved failures recorded.')).toBeVisible();
  expect(await refreshButton.boundingBox()).toEqual(before);
  soundsAvailable = true;
  await refreshButton.click();
  await expect(page.getByRole('heading', { name: 'Outside Analysis Count (2)' })).toBeVisible();
});

test('opening Detail before the first failure lookup finishes shows that records are loading', async ({ page }, testInfo) => {
  const heldLookups = [];
  let signalLookupStarted;
  let lookupStarted = new Promise((resolve) => { signalLookupStarted = resolve; });
  await openSettings(page, testInfo, { effective_sound_directory: '/music/saved', sound_directory_source: 'settings' }, async () => {
    signalLookupStarted();
    await new Promise((resolve) => { heldLookups.push(resolve); });
    return { counts: { step1: 0, step2: 0 }, total: 0, failures: [] };
  });
  await lookupStarted;
  lookupStarted = new Promise((resolve) => { signalLookupStarted = resolve; });
  await page.locator('.status-detail-title').click();
  await lookupStarted;
  await expect(page.getByText('Loading failure details…')).toBeVisible();
  for (const release of heldLookups) release();
  await expect(page.getByText('No unresolved failures recorded.')).toBeVisible();
  await expect(page.getByText('Loading failure details…')).toHaveCount(0);
});

test('analysis list load error is visible and Refresh results recovers', async ({ page }, testInfo) => {
  let available = false;
  await openSettings(page, testInfo, { effective_sound_directory: '/music/saved', sound_directory_source: 'settings' }, null, () => available
    ? { total: 2, sounds: [
      { hash: 'one', title: 'Recovered track', path: '/music/recovered.wav' },
      { hash: 'two', title: 'Second track', path: '/music/second.wav' },
    ] }
    : { status: 503, body: { status: 'error' } });
  await page.locator('.status-detail-title').click();
  await expect(page.getByRole('alert').getByText('Could not load sounds outside Analysis Count.')).toBeVisible();
  available = true;
  await page.getByRole('button', { name: 'Refresh results' }).click();
  await expect(page.getByText('Recovered track')).toBeVisible();
  await expect(page.getByRole('alert').getByText('Could not load sounds outside Analysis Count.')).toHaveCount(0);
});

test('switching backends refreshes the analysis list even when both gaps are equal', async ({ page }, testInfo) => {
  const nextBackend = 'http://127.0.0.2:18081/';
  await page.route('**/front-api/settings', async (route) => {
    await route.fulfill({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ backendServer: nextBackend, websocketServer: 'ws://127.0.0.1:8080' }),
    });
  });
  await openSettings(page, testInfo, { effective_sound_directory: '/music/saved', sound_directory_source: 'settings' }, null, (url) => ({
    total: 2,
    sounds: [{
      hash: url.hostname === '127.0.0.2' ? 'new-library' : 'old-library',
      title: url.hostname === '127.0.0.2' ? 'New library track' : 'Old library track',
      path: url.hostname === '127.0.0.2' ? '/new/track.wav' : '/old/track.wav',
    }],
  }));
  await page.locator('.status-detail-title').click();
  await expect(page.getByText('Old library track')).toBeVisible();
  await page.getByRole('textbox', { name: 'Backend Server' }).fill(nextBackend);
  await page.getByRole('button', { name: 'backend update' }).click();
  await expect(page.getByText('New library track')).toBeVisible();
  await expect(page.getByText('Old library track')).toHaveCount(0);
  await expect(page.getByText(/Failed-file records could not be loaded · 2 sounds outside Analysis Count/)).toBeVisible();
});

test('large analysis list keeps short pages and searches titles and paths across all records', async ({ page }, testInfo) => {
  const sounds = Array.from({ length: 1000 }, (_, index) => ({
    hash: `sound-${index}`,
    title: `Unanalysed sound ${index}`,
    path: `/music/sound-${index === 999 ? 'late-result' : index}.wav`,
  }));
  await openSettings(page, testInfo, { effective_sound_directory: '/music/saved', sound_directory_source: 'settings' }, null, (url) => {
    const offset = Number(url.searchParams.get('offset'));
    const limit = Number(url.searchParams.get('limit'));
    const search = url.searchParams.get('search') || '';
    const matching = search ? sounds.filter((sound) => sound.title.includes(search) || sound.path.includes(search)) : sounds;
    return { total: matching.length, sounds: matching.slice(offset, offset + limit), limit, offset };
  });
  await page.locator('.status-detail-title').click();
  await expect(page.getByRole('heading', { name: 'Outside Analysis Count (1000)' })).toBeVisible();
  await expect(page.locator('.analysis-row')).toHaveCount(10);
  await expect(page.getByText('Showing 1–10 of 1000')).toBeVisible();
  const searchFieldWidth = await page.locator('.analysis-search-input').evaluate((container) => ({
    container: container.getBoundingClientRect().width,
    input: container.querySelector('input').getBoundingClientRect().width,
  }));
  expect(searchFieldWidth.input).toBeGreaterThan(searchFieldWidth.container * 0.8);
  await expect(page.getByText('Unanalysed sound 0', { exact: true })).toBeVisible();
  await expect(page.getByText('Unanalysed sound 999', { exact: true })).toHaveCount(0);
  const analysisList = page.getByRole('region', { name: 'Sounds outside Analysis Count' });
  const listSize = await analysisList.evaluate((element) => ({ height: element.clientHeight, contentHeight: element.scrollHeight }));
  expect(listSize.contentHeight).toBeGreaterThan(listSize.height);
  // Scroll the list itself so the assertion does not depend on viewport overlays or pointer placement.
  const analysisScrollTop = await analysisList.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    return element.scrollTop;
  });
  expect(analysisScrollTop).toBeGreaterThan(0);
  await page.locator('.analysis-row').last().scrollIntoViewIfNeeded();
  await expectRowInsideScrollableList(page.locator('.analysis-row').last());
  await page.getByRole('button', { name: 'Next page' }).scrollIntoViewIfNeeded();
  if (testInfo.project.name.includes('1920x1080') || testInfo.project.name.includes('320x667')) {
    await page.locator('.analysis-search').scrollIntoViewIfNeeded();
    await testInfo.attach('analysis-search-many-results', { body: await page.screenshot(), contentType: 'image/png' });
  }
  await page.getByRole('button', { name: 'Next page' }).click();
  await expect(page.getByText('Unanalysed sound 10', { exact: true })).toBeVisible();
  await expect(page.getByText('Page 2 / 100')).toBeVisible();
  await page.getByRole('button', { name: 'Previous page' }).click();
  await expect(page.getByText('Unanalysed sound 0', { exact: true })).toBeVisible();
  await page.getByRole('textbox', { name: 'Search title or file path' }).fill('late-result');
  await page.getByRole('button', { name: 'Search all' }).click();
  await expect(page.getByRole('heading', { name: 'Outside Analysis Count (1 match)' })).toBeVisible();
  await expect(page.getByText('Unanalysed sound 999', { exact: true })).toBeVisible();
  await expect(page.locator('.analysis-row')).toHaveCount(1);
  await page.getByRole('textbox', { name: 'Search title or file path' }).fill('%');
  await page.getByRole('textbox', { name: 'Search title or file path' }).press('Enter');
  await expect(page.getByText('No songs match this search.')).toBeVisible();
  await page.getByRole('button', { name: 'Clear search' }).click();
  await expect(page.getByRole('heading', { name: 'Outside Analysis Count (1000)' })).toBeVisible();
  await expect(page.locator('.analysis-row')).toHaveCount(10);
  const pageWidth = await page.locator('.analysis-gap').evaluate((element) => ({ clientWidth: element.clientWidth, scrollWidth: element.scrollWidth }));
  expect(pageWidth.scrollWidth).toBeLessThanOrEqual(pageWidth.clientWidth);
});

test('a matching Analysis and Sound Count keeps the normal Detail compact', async ({ page }, testInfo) => {
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:8080\//, (webSocket) => {
    webSocket.send(JSON.stringify({
      ...LAYOUT_WEBSOCKET_STATUS,
      context: {
        ...LAYOUT_WEBSOCKET_STATUS.context,
        regist_data_count: { ...LAYOUT_WEBSOCKET_STATUS.context.regist_data_count, analysis_sound: 8 },
      },
    }));
  });
  await openSettings(page, testInfo, { effective_sound_directory: '/music/saved', sound_directory_source: 'settings' });
  await page.locator('.status-detail-title').click();
  await expect(page.getByText('No unresolved failures recorded.')).toBeVisible();
  await expect(page.getByRole('heading', { name: /Outside Analysis Count/ })).toHaveCount(0);
});

test('an active Step2 names the running work instead of calling the count gap a failure', async ({ page }, testInfo) => {
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:8080\//, (webSocket) => {
    webSocket.send(JSON.stringify({
      ...LAYOUT_WEBSOCKET_STATUS,
      context: {
        ...LAYOUT_WEBSOCKET_STATUS.context,
        regist_status: true,
        regist_status_step2: true,
      },
    }));
  });
  await openSettings(page, testInfo, { effective_sound_directory: '/music/saved', sound_directory_source: 'settings' });
  await expect(page.getByText('In progress', { exact: true })).toBeVisible();
  await expect(page.getByText('Step2 is analyzing volume.')).toBeVisible();
  await expect(page.getByText('Check analysis', { exact: true })).toHaveCount(0);
});

test('an idle status broadcast reveals a Step2 failure missed between broadcasts', async ({ page }, testInfo) => {
  let statusSocket;
  let failures = [];
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:8080\//, (webSocket) => {
    statusSocket = webSocket;
    webSocket.send(JSON.stringify(LAYOUT_WEBSOCKET_STATUS));
  });
  await openSettings(page, testInfo, { effective_sound_directory: '/music/saved', sound_directory_source: 'settings' }, () => ({
    counts: { step1: 0, step2: failures.length }, total: failures.length, failures,
  }));
  await page.locator('.status-detail-title').click();
  await expect(page.getByText(/no failed files recorded/)).toBeVisible();
  failures = [{ step: 2, target: '/music/late-step2.wav', reason: 'Could not analyze audio loudness.' }];
  statusSocket.send(changedStatus({ failures: failureSummary(0, 1, '2026-12-29T10:00:00.000Z') }));
  await expect(page.getByText('/music/late-step2.wav')).toBeVisible();
  await expect(page.getByText('1 failed file recorded')).toBeVisible();
});

test('a successful idle refresh clears a transient failure-history error', async ({ page }, testInfo) => {
  let statusSocket;
  let historyAvailable = false;
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:8080\//, (webSocket) => {
    statusSocket = webSocket;
    webSocket.send(JSON.stringify(LAYOUT_WEBSOCKET_STATUS));
  });
  await openSettings(page, testInfo, { effective_sound_directory: '/music/saved', sound_directory_source: 'settings' }, () => historyAvailable
    ? { counts: { step1: 0, step2: 1 }, total: 1, failures: [{ step: 2, target: '/music/recovered-step2.wav', reason: 'Could not analyze audio loudness.' }] }
    : { status: 503, body: { status: 'error' } });
  await page.locator('.status-detail-title').click();
  await expect(page.getByText('Status unavailable')).toBeVisible();
  await expect(page.getByRole('alert').getByText('Could not load failure records.')).toBeVisible();
  historyAvailable = true;
  statusSocket.send(changedStatus({ failures: failureSummary(0, 1, '2026-12-29T10:00:00.000Z') }));
  await expect(page.getByText('/music/recovered-step2.wav')).toBeVisible();
  await expect(page.getByText('Needs attention')).toBeVisible();
  await expect(page.getByText('Status unavailable')).toHaveCount(0);
});

test('an idle status update waits for an in-flight failure lookup before refreshing', async ({ page }, testInfo) => {
  let statusSocket;
  let failures = [];
  let holdNextLookup = false;
  let releaseLookup;
  let signalLookupStarted;
  const lookupStarted = new Promise((resolve) => { signalLookupStarted = resolve; });
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:8080\//, (webSocket) => {
    statusSocket = webSocket;
    webSocket.send(JSON.stringify(LAYOUT_WEBSOCKET_STATUS));
  });
  await openSettings(page, testInfo, { effective_sound_directory: '/music/saved', sound_directory_source: 'settings' }, async () => {
    const currentFailures = failures.slice();
    if (holdNextLookup) {
      holdNextLookup = false;
      signalLookupStarted();
      await new Promise((resolve) => { releaseLookup = resolve; });
    }
    return { counts: { step1: 0, step2: currentFailures.length }, total: currentFailures.length, failures: currentFailures };
  });
  await expect(page.getByText(/no failed files recorded/)).toBeVisible();
  holdNextLookup = true;
  statusSocket.send(changedStatus({ failures: failureSummary(0, 0, '2026-12-29T09:00:00.000Z') }));
  await lookupStarted;
  failures = [{ step: 2, target: '/music/delayed-step2.wav', reason: 'Could not analyze audio loudness.' }];
  statusSocket.send(changedStatus({ failures: failureSummary(0, 1, '2026-12-29T10:00:00.000Z') }));
  releaseLookup();
  await expect(page.getByText('1 failed file recorded')).toBeVisible();
  await page.locator('.status-detail-title').click();
  await expect(page.getByText('/music/delayed-step2.wav')).toBeVisible();
  const secondLookupStarted = new Promise((resolve) => { signalLookupStarted = resolve; });
  holdNextLookup = true;
  statusSocket.send(changedStatus({ failures: failureSummary(0, 1, '2026-12-29T11:00:00.000Z') }));
  await secondLookupStarted;
  await expect(page.getByText('/music/delayed-step2.wav')).toBeVisible();
  await expect(page.getByText('Loading failure details…')).toHaveCount(0);
  releaseLookup();
});

test('a status with changed failure and analysis counts keeps the failure and analysis rows on screen while they are checked again', async ({ page }, testInfo) => {
  let statusSocket;
  let holdLookups = false;
  const heldLookups = [];
  let failureTarget = '/music/before-step2.wav';
  let analysisTitle = 'Waiting track before';
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:8080\//, (webSocket) => {
    statusSocket = webSocket;
    webSocket.send(JSON.stringify(LAYOUT_WEBSOCKET_STATUS));
  });
  /** Hold a lookup that starts while holdLookups is set, and answer with the values at release time. */
  const held = async (answer) => {
    if (holdLookups) await new Promise((resolve) => { heldLookups.push(resolve); });
    return answer();
  };
  await openSettings(page, testInfo, { effective_sound_directory: '/music/saved', sound_directory_source: 'settings' },
    () => held(() => ({ counts: { step1: 0, step2: 1 }, total: 1, failures: [{ step: 2, target: failureTarget, reason: 'Could not analyze audio loudness.' }] })),
    () => held(() => ({ total: 1, sounds: [{ hash: 'waiting', title: analysisTitle, path: '/music/waiting.wav' }] })));
  await page.locator('.status-detail-title').click();
  await expect(page.getByText('/music/before-step2.wav')).toBeVisible();
  await expect(page.getByText('Waiting track before')).toBeVisible();
  holdLookups = true;
  // A short Step2 job (for example one re-measured sound) starts and ends, recording a failure and analyzing a sound.
  statusSocket.send(changedStatus({ context: { regist_status: true, regist_status_step2: true } }));
  statusSocket.send(changedStatus({ failures: failureSummary(0, 1, '2026-12-29T10:00:00.000Z'), counts: { analysis_sound: 7, sound: 9 } }));
  await expect.poll(() => heldLookups.length).toBeGreaterThanOrEqual(2);
  await expect(page.getByText('Loading failure details…')).toHaveCount(0);
  await expect(page.getByText('Loading sounds…')).toHaveCount(0);
  await expect(page.getByText('/music/before-step2.wav')).toBeVisible();
  await expect(page.getByText('Waiting track before')).toBeVisible();
  failureTarget = '/music/after-step2.wav';
  analysisTitle = 'Waiting track after';
  holdLookups = false;
  for (const release of heldLookups) release();
  await expect(page.getByText('/music/after-step2.wav')).toBeVisible();
  await expect(page.getByText('Waiting track after')).toBeVisible();
});

test('a changed Analysis Count keeps the analysis rows on screen while the list is checked again', async ({ page }, testInfo) => {
  let statusSocket;
  let holdLookups = false;
  const heldLookups = [];
  let analysisTitle = 'Gap track before';
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:8080\//, (webSocket) => {
    statusSocket = webSocket;
    webSocket.send(JSON.stringify(LAYOUT_WEBSOCKET_STATUS));
  });
  await openSettings(page, testInfo, { effective_sound_directory: '/music/saved', sound_directory_source: 'settings' }, () => ({
    counts: { step1: 0, step2: 0 }, total: 0, failures: [],
  }), async () => {
    if (holdLookups) await new Promise((resolve) => { heldLookups.push(resolve); });
    return { total: 1, sounds: [{ hash: 'gap', title: analysisTitle, path: '/music/gap.wav' }] };
  });
  await page.locator('.status-detail-title').click();
  await expect(page.getByText('Gap track before')).toBeVisible();
  holdLookups = true;
  statusSocket.send(changedStatus({ counts: { analysis_sound: LAYOUT_WEBSOCKET_STATUS.context.regist_data_count.analysis_sound - 1 } }));
  await expect.poll(() => heldLookups.length).toBeGreaterThanOrEqual(1);
  await expect(page.getByText('3 sounds outside Analysis Count', { exact: false })).toBeVisible();
  await expect(page.getByText('Loading sounds…')).toHaveCount(0);
  await expect(page.getByText('Gap track before')).toBeVisible();
  analysisTitle = 'Gap track after';
  holdLookups = false;
  for (const release of heldLookups) release();
  await expect(page.getByText('Gap track after')).toBeVisible();
});

test('a status whose list values did not change reads no list again, and a changed value reads only its own list', async ({ page }, testInfo) => {
  let statusSocket;
  const reads = [];
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:8080\//, (webSocket) => {
    statusSocket = webSocket;
    webSocket.send(JSON.stringify(LAYOUT_WEBSOCKET_STATUS));
  });
  page.on('request', (request) => {
    const match = /\/api\/(registration_failures|unanalysed_sounds|undetected_bpm_sounds)/.exec(request.url());
    if (match) reads.push(match[1]);
  });
  await openSettings(page, testInfo, { effective_sound_directory: '/music/saved', sound_directory_source: 'settings' }, () => ({
    counts: { step1: 0, step2: 0 }, total: 0, failures: [],
  }));
  await page.locator('.status-detail-title').click();
  await expect(page.getByText('Unanalysed track one')).toBeVisible();
  await expect(page.getByText('No unresolved failures recorded.')).toBeVisible();
  // Let the reads started by opening the page and the panel finish before counting.
  await page.waitForTimeout(1000);
  reads.length = 0;
  // Only the album count and the registration state changed: no list depends on them.
  statusSocket.send(changedStatus({ counts: { album: 5 }, context: { regist_status: true, regist_status_step1: true } }));
  statusSocket.send(changedStatus({ counts: { album: 5 } }));
  await expect(page.getByText('Count differs', { exact: true })).toBeVisible();
  await page.waitForTimeout(500);
  expect(reads).toEqual([]);
  // The number of sounds with BPM 0 changed: only that list is read again.
  statusSocket.send(changedStatus({ counts: { album: 5, undetected_bpm: 1 } }));
  await expect.poll(() => reads).toEqual(['undetected_bpm_sounds']);
});

test('long failure lists can be browsed in bounded pages on Settings', async ({ page }, testInfo) => {
  const failures = Array.from({ length: 30 }, (_, index) => ({
    step: 1,
    target: `/music/failed-${String(index).padStart(2, '0')}.wav`,
    reason: 'Could not read audio metadata.',
    updatedAt: '2026-10-31T00:00:00Z',
  }));
  await openSettings(page, testInfo, { effective_sound_directory: '/music/saved', sound_directory_source: 'settings' }, (url) => {
    const offset = Number(url.searchParams.get('offset'));
    const limit = Number(url.searchParams.get('limit'));
    return { counts: { step1: 30, step2: 0 }, total: 30, failures: failures.slice(offset, offset + limit) };
  });
  await page.locator('.status-detail-title').click();
  await expect(page.getByText('/music/failed-00.wav')).toBeVisible();
  const failureList = page.getByRole('region', { name: 'Unresolved failure records' });
  const listSize = await failureList.evaluate((element) => ({ height: element.clientHeight, contentHeight: element.scrollHeight }));
  expect(listSize.contentHeight).toBeGreaterThan(listSize.height);
  // Scroll the list itself so the assertion does not depend on viewport overlays or pointer placement.
  const failureScrollTop = await failureList.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    return element.scrollTop;
  });
  expect(failureScrollTop).toBeGreaterThan(0);
  await page.locator('.failure-row').last().scrollIntoViewIfNeeded();
  await expectRowInsideScrollableList(page.locator('.failure-row').last());
  await expect(page.getByText('/music/failed-29.wav')).toHaveCount(0);
  await page.getByRole('button', { name: 'Next' }).click();
  await expect(page.getByText('/music/failed-29.wav')).toBeVisible();
  await expect(page.getByText('26–30 / 30')).toBeVisible();
  await page.getByRole('button', { name: 'Previous' }).click();
  await expect(page.getByText('/music/failed-00.wav')).toBeVisible();
});

test('explicit environment directory is visible, locked, and does not replace the saved value', async ({ page }, testInfo) => {
  await openSettings(page, testInfo, {
    effective_sound_directory: '/music/override',
    sound_directory_source: 'environment',
  });
  const directory = page.locator('input[name="sound_directory"]');
  await expect(directory).toHaveValue('/music/override');
  await expect(directory).toBeDisabled();
  await expect(page.getByText('SOUND_PATH or SOUND_DIRECTORY fixes this path')).toBeVisible();
  const savedRequest = page.waitForRequest((request) => request.url().endsWith('/api/update_setting'));
  await page.getByRole('button', { name: 'setting update' }).click();
  const body = (await savedRequest).postData() || '';
  expect(body).toContain('/music/saved');
  expect(body).not.toContain('/music/override');
});

test('default directory is shown and can be replaced by a saved subdirectory', async ({ page }, testInfo) => {
  await openSettings(page, testInfo, {
    sound_directory: '',
    effective_sound_directory: '/music',
    sound_directory_source: 'default',
  });
  const directory = page.locator('input[name="sound_directory"]');
  await expect(directory).toHaveValue('/music');
  await expect(directory).toBeEnabled();
  await expect(page.getByText('Using the backend default.')).toBeVisible();
  await directory.fill('/music/subdirectory');
  const savedRequest = page.waitForRequest((request) => request.url().endsWith('/api/update_setting'));
  await page.getByRole('button', { name: 'setting update' }).click();
  expect((await savedRequest).postData()).toContain('/music/subdirectory');
});

test('registration errors are visible, with a safe fallback for unexpected server failures', async ({ page }, testInfo) => {
  await openSettings(page, testInfo, {
    effective_sound_directory: '/music/saved',
    sound_directory_source: 'settings',
  });
  let errorResponse = {
    status: 400,
    body: { status: 'error', detail: 'Set an absolute Sound Directory other than the filesystem root inside the backend container.' },
  };
  await page.route('**/api/sound_regist', async (route) => {
    await route.fulfill({
      status: errorResponse.status,
      headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json' },
      body: JSON.stringify(errorResponse.body),
    });
  });
  await page.getByRole('button', { name: 'sound regist' }).click();
  let errorMessage = page.locator('sw-message-button').last();
  await expect(errorMessage.locator('p')).toHaveText(errorResponse.body.detail);
  await expect(errorMessage).not.toHaveClass(/sound-registration-summary/);
  await expect(page.getByText('Sound Registing.')).toBeHidden();
  await errorMessage.locator('input[type="button"]').click();

  errorResponse = { status: 500, body: { status: 'error', message: 'internal database details' } };
  await page.getByRole('button', { name: 'sound regist' }).click();
  errorMessage = page.locator('sw-message-button').last();
  await expect(errorMessage.locator('p')).toHaveText('Could not register sounds. Check the Sound Directory and try again.');
  await expect(errorMessage).not.toHaveClass(/sound-registration-summary/);
  await expect(page.getByText('Sound Registing.')).toBeHidden();
});
test('successful registration still confirms completion', async ({ page }, testInfo) => {
  await openSettings(page, testInfo, {
    effective_sound_directory: '/music/saved',
    sound_directory_source: 'settings',
  });
  await page.getByRole('button', { name: 'sound regist' }).click();
  await expect(page.locator('sw-message-button').last().locator('p')).toHaveText('Sound Registed.');
  await expect(page.locator('sw-message-button').last()).not.toHaveClass(/sound-registration-summary/);
  await expect(page.getByText('Sound Registing.')).toBeHidden();
});

test('failure-history outage is visible after a scan that continues past a failed file', async ({ page }, testInfo) => {
  await openSettings(page, testInfo, { effective_sound_directory: '/music/saved', sound_directory_source: 'settings' });
  await page.route('**/api/sound_regist', async (route) => {
    await route.fulfill({
      status: 200,
      headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json' },
      body: JSON.stringify({
        count: 1,
        failedCount: 1,
        failures: [{ target: '/music/bad.wav', reason: 'Could not read audio metadata.' }],
        historyUnavailable: true,
      }),
    });
  });
  await page.getByRole('button', { name: 'sound regist' }).click();
  const notification = page.locator('sw-message-button[role="alert"]').last();
  await expect(notification.locator('p')).toContainText('Failure history could not be saved');
  await notification.locator('input[value="Details"]').click();
  await expect(page.getByRole('dialog', { name: 'Incomplete sound files' }).getByText('/music/bad.wav')).toBeVisible();
});

test('history update failure is visible even when all files were registered', async ({ page }, testInfo) => {
  await openSettings(page, testInfo, { effective_sound_directory: '/music/saved', sound_directory_source: 'settings' });
  await page.route('**/api/sound_regist', async (route) => {
    await route.fulfill({
      status: 200,
      headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json' },
      body: JSON.stringify({ count: 2, failedCount: 0, failures: [], historyUnavailable: true }),
    });
  });
  await page.getByRole('button', { name: 'sound regist' }).click();
  const notification = page.locator('sw-message-button[role="alert"]').last();
  await expect(notification.locator('p')).toContainText('Failure history could not be saved');
  await expect(notification.locator('input[value="Details"]')).toHaveCount(0);
  await expect(page.getByText('Sound Registed.')).toHaveCount(0);
});

test('partial registration shows every incomplete file instead of a success message', async ({ page }, testInfo) => {
  await openSettings(page, testInfo, {
    effective_sound_directory: '/music/saved',
    sound_directory_source: 'settings',
  });
  await page.route('**/api/sound_regist', async (route) => {
    await route.fulfill({
      status: 200,
      headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json' },
      body: JSON.stringify({
        count: 1,
        failedCount: 2,
        failures: [
          { target: '/music/bad.wav', reason: 'Could not read audio metadata.' },
          { target: '/music/queue.wav', reason: 'Sound saved, but audio analysis could not be queued.' },
        ],
      }),
    });
  });
  await page.getByRole('button', { name: 'sound regist' }).click();
  const notification = page.locator('sw-message-button[role="alert"]').last();
  await expect(notification).toHaveClass(/sound-registration-summary/);
  await expect(notification.locator('p')).toHaveText('Sound registration finished with 2 incomplete files.');
  await expect(notification.locator('li')).toHaveCount(0);
  await notification.locator('input[value="Details"]').click();
  const details = page.getByRole('dialog', { name: 'Incomplete sound files' });
  await expect(details.locator('li > code')).toHaveText([
    '/music/bad.wav',
    '/music/queue.wav',
  ]);
  await expect(details.locator('li > span')).toHaveText([
    'Could not read audio metadata.',
    'Sound saved, but audio analysis could not be queued.',
  ]);
  await expect(details.locator('.sound-registration-scroll-hint')).toHaveCount(0);
  await details.getByRole('button', { name: 'Close' }).click();
  await expect(details).toHaveCount(0);
  await expect(notification).toBeVisible();
  await expect(page.getByText('Sound Registed.')).toHaveCount(0);
  await expect(page.getByText('Sound Registing.')).toBeHidden();
});

test('missing file details are explained instead of showing an empty dialog', async ({ page }, testInfo) => {
  await openSettings(page, testInfo, {
    effective_sound_directory: '/music/saved',
    sound_directory_source: 'settings',
  });
  await page.route('**/api/sound_regist', async (route) => {
    await route.fulfill({
      status: 200,
      headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json' },
      body: JSON.stringify({ count: 0, failedCount: 1, failures: [] }),
    });
  });
  await page.getByRole('button', { name: 'sound regist' }).click();
  const notification = page.locator('sw-message-button.sound-registration-summary');
  await expect(notification.locator('p')).toHaveText('Sound registration finished with 1 incomplete file.');
  await notification.locator('input[value="Details"]').click();
  const details = page.getByRole('dialog', { name: 'Incomplete sound files' });
  await expect(details.getByText('The server did not provide file details.')).toBeVisible();
  await expect(details.locator('li')).toHaveCount(0);
  await details.getByRole('button', { name: 'Close' }).click();
});

test('long failure lists open on demand and remain readable', async ({ page }, testInfo) => {
  await openSettings(page, testInfo, {
    effective_sound_directory: '/music/saved',
    sound_directory_source: 'settings',
  });
  const failures = Array.from({ length: 30 }, (_, index) => ({
    target: `/music/nested/a-very-long-audio-filename-for-registration-${index}.wav`,
    reason: 'Could not read audio metadata.',
  }));
  await page.route('**/api/sound_regist', async (route) => {
    await route.fulfill({
      status: 200,
      headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json' },
      body: JSON.stringify({ count: 0, failedCount: failures.length, failures }),
    });
  });
  await page.getByRole('button', { name: 'sound regist' }).click();
  const notification = page.locator('sw-message-button.sound-registration-summary');
  await expect(notification.locator('p')).toHaveText('Sound registration finished with 30 incomplete files.');
  await expect(notification.locator('li')).toHaveCount(0);
  await expect(page.getByText('Sound Registing.')).toBeHidden();
  if (testInfo.project.name.endsWith('320x667')) {
    await testInfo.attach('failure-summary', { body: await page.screenshot(), contentType: 'image/png' });
  }
  await notification.locator('input[value="Details"]').click();
  const details = page.getByRole('dialog', { name: 'Incomplete sound files' });
  await expect(details.locator('li').last()).toContainText(failures.at(-1).target);
  const failureList = details.locator('ol');
  const dimensions = await failureList.evaluate((element) => ({
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight,
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
  }));
  expect(dimensions.scrollHeight).toBeGreaterThan(dimensions.clientHeight);
  expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.clientWidth);
  await expect(details.locator('.sound-registration-scroll-hint')).toBeVisible();
  await expect(details.getByRole('button', { name: 'Close' })).toBeInViewport();
  if (testInfo.project.name.endsWith('320x667')) {
    await testInfo.attach('failure-dialog-start', { body: await page.screenshot(), contentType: 'image/png' });
  }
  await failureList.focus();
  await page.keyboard.press('End');
  await expect.poll(() => details.locator('li').last().evaluate((lastFailure) => {
    const list = lastFailure.parentElement;
    const targetBounds = lastFailure.getBoundingClientRect();
    const listBounds = list.getBoundingClientRect();
    return targetBounds.top >= listBounds.top && targetBounds.bottom <= listBounds.bottom;
  })).toBe(true);
  if (testInfo.project.name.endsWith('320x667')) {
    await testInfo.attach('failure-dialog-end', { body: await page.screenshot(), contentType: 'image/png' });
  }
  await page.keyboard.press('Escape');
  await expect(details).toHaveCount(0);
  await expect(notification).toBeVisible();
  await notification.locator('input[value="Details"]').click();
  await details.getByRole('button', { name: 'Close' }).click();
  await expect(details).toHaveCount(0);
  await expect(notification.locator('input[value="Close"]')).toBeInViewport();
  await notification.locator('input[value="Close"]').click();
  await expect(notification).toHaveCount(0);
});
test('status check failures and an active scan are reported before registration starts', async ({ page }, testInfo) => {
  await openSettings(page, testInfo, {
    effective_sound_directory: '/music/saved',
    sound_directory_source: 'settings',
  });
  let statusResponse = { status: 503, body: { status: 'error' } };
  let registrationRequests = 0;
  await page.route('**/api/site_status', async (route) => {
    await route.fulfill({
      status: statusResponse.status,
      headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json' },
      body: JSON.stringify(statusResponse.body),
    });
  });
  await page.route('**/api/sound_regist', async (route) => {
    registrationRequests += 1;
    await route.fulfill({
      status: 200,
      headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json' },
      body: JSON.stringify({ count: 1 }),
    });
  });

  await page.getByRole('button', { name: 'sound regist' }).click();
  let message = page.locator('sw-message-button').last();
  await expect(message.locator('p')).toHaveText('Could not check registration status.');
  await message.locator('input[type="button"]').click();
  statusResponse = { status: 200, body: { regist_status: true } };
  await page.getByRole('button', { name: 'sound regist' }).click();
  message = page.locator('sw-message-button').last();
  await expect(message.locator('p')).toHaveText('Sound registration is already running.');
  expect(registrationRequests).toBe(0);
});

test('setup registration failure closes progress and displays the API reason', async ({ page }, testInfo) => {
  const frontendUrl = testInfo.project.use.baseURL;
  await installSyntheticNetworkMocks(page, DEFAULT_SYNTHETIC_BACKEND_URL);
  await installSyntheticFrontendConfigMock(page, frontendUrl, DEFAULT_SYNTHETIC_BACKEND_URL);
  const reason = 'Set an absolute Sound Directory other than the filesystem root inside the backend container.';
  await page.route('**/api/sound_regist', async (route) => {
    await route.fulfill({
      status: 400,
      headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'error', detail: reason }),
    });
  });
  await page.goto(buildRouteUrl(frontendUrl, '/setup'), { waitUntil: 'domcontentloaded' });
  await page.locator('input[value="SetUp"]').click();
  await expect(page.locator('sw-message-button').last().locator('p')).toHaveText(reason);
  await expect(page.getByText('Sound Registing.')).toBeHidden();
});

test('setup reports partial registration instead of completion', async ({ page }, testInfo) => {
  const frontendUrl = testInfo.project.use.baseURL;
  await installSyntheticNetworkMocks(page, DEFAULT_SYNTHETIC_BACKEND_URL);
  await installSyntheticFrontendConfigMock(page, frontendUrl, DEFAULT_SYNTHETIC_BACKEND_URL);
  await page.route('**/api/sound_regist', async (route) => {
    await route.fulfill({
      status: 200,
      headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json' },
      body: JSON.stringify({
        count: 0,
        failedCount: 1,
        failures: [{ target: '/music/bad.wav', reason: 'Could not read audio metadata.' }],
      }),
    });
  });
  await page.goto(buildRouteUrl(frontendUrl, '/setup'), { waitUntil: 'domcontentloaded' });
  await page.locator('input[value="SetUp"]').click();
  const notification = page.locator('sw-message-button[role="alert"]').last();
  await expect(notification.locator('p')).toHaveText('Sound registration finished with 1 incomplete file.');
  await notification.locator('input[value="Details"]').click();
  const details = page.getByRole('dialog', { name: 'Incomplete sound files' });
  await expect(details.locator('li > code')).toHaveText('/music/bad.wav');
  await expect(details.locator('li > span')).toHaveText('Could not read audio metadata.');
  await expect(page.getByText('Sound Registed.')).toHaveCount(0);
  await expect(page.getByText('Sound Registing.')).toBeHidden();
});
