import { test, expect } from '@playwright/test';
import {
  seedProject,
  applyAuth,
  auth,
  cleanup,
  jsonOk,
  postWithRetry,
  uploadFixtureVideo,
  type Created,
} from './helpers';
import { freshUser } from './shared-user';

/**
 * fps sampling, end to end on a real transcoded video.
 *
 * This checks two things that only a full run can: the backend turns "2 fps"
 * into the right set of frames, and the editor's navigation keys then behave
 * as annotators expect. A and D move between the sampled frames, because those
 * frames are the work to do. Q and E still step one frame at a time and
 * deliberately leave the sampled set, so the frames between two sampled frames
 * can still be inspected.
 */

test('fps sampling picks the right frames, and A/D move between them', async ({
  page,
  request,
}) => {
  test.slow(); // includes a real upload and HLS transcode
  const user = await freshUser(page.request);
  const project = await seedProject(request, user, { labels: ['KF Label'] });

  const dataset = await uploadFixtureVideo(request, user, project.dataset.id);
  expect(dataset.fps).toBeCloseTo(30, 0);
  expect(dataset.frame_count).toBeGreaterThan(60);

  // 2 fps of a 30 fps video = every 15th frame.
  const sample = await jsonOk<Created & { sample_type: string; keyframes: { frames: number[] } }>(
    await postWithRetry(
      request,
      `/api/samples?dataset_id=${project.dataset.id}`,
      { name: 'KF Sample', sampling_mode: 'fps', sampling_fps: 2 },
      auth(user),
    ),
    'create sample',
  );
  expect(sample.sample_type).toBe('keyframes');
  expect(sample.keyframes.frames.slice(0, 4)).toEqual([0, 15, 30, 45]);

  await applyAuth(page, user);
  await page.goto(`/editor/${sample.id}`);
  await expect(page.getByTestId('annotation-canvas')).toBeVisible();

  // The editor derives the frame from the video element; read it the same way.
  const currentFrame = () =>
    page.evaluate(() => {
      const v = document.querySelector('video');
      if (!v) return -1;
      // `|| 0` normalises JS's -0 (Math.round(-0.4)) so equality checks behave.
      return Math.round(v.currentTime * 30 - 0.5) || 0;
    });
  await expect.poll(currentFrame, { timeout: 20_000 }).toBe(0);

  // A and D step through the sampled frames.
  await page.keyboard.press('d');
  await expect.poll(currentFrame).toBe(15);
  await page.keyboard.press('d');
  await expect.poll(currentFrame).toBe(30);
  await page.keyboard.press('a');
  await expect.poll(currentFrame).toBe(15);

  // Q and E step one frame from wherever A and D left off.
  await page.keyboard.press('e');
  await expect.poll(currentFrame).toBe(16);
  await page.keyboard.press('q');
  await expect.poll(currentFrame).toBe(15);

  await cleanup(request, user, project.org.slug);
});
