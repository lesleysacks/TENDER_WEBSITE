/*
 * Hero video: a phone-shaped card opens the factory video in a larger player.
 * Nothing heavy loads with the page: the video file is only attached when someone presses play.
 */
(function () {
  'use strict';
  const opener = document.querySelector('[data-video-open]');
  const dialog = document.querySelector('[data-video-dialog]');
  const video = document.querySelector('[data-video-el]');
  if (!opener || !dialog || !video || typeof dialog.showModal !== 'function') return;

  const SRC = 'assets/video/pureline-video.mp4';
  const close = () => dialog.close();

  opener.addEventListener('click', () => {
    if (!video.getAttribute('src')) video.setAttribute('src', SRC);
    video.preload = 'auto';
    video.load();
    dialog.showModal();
    const started = video.play();
    if (started && typeof started.catch === 'function') started.catch(() => { /* the visitor can press play */ });
  });

  dialog.querySelector('[data-video-close]').addEventListener('click', close);
  // Clicking the dark area outside the player closes it too.
  dialog.addEventListener('click', (event) => { if (event.target === dialog) close(); });
  dialog.addEventListener('close', () => {
    video.pause();
    video.currentTime = 0;
    opener.focus({ preventScroll: true });
  });
})();
