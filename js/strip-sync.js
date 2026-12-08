/*
 * Keeps the moving logo strip going without a visible restart.
 * The strip is one 60-second loop. This runs before the page is drawn and starts the loop
 * part-way through (by the wall clock), so a reload or coming back from another page
 * carries on from about where the strip was instead of snapping back to the beginning.
 */
(function () {
  var LOOP_SECONDS = 60;
  var offset = (Date.now() / 1000) % LOOP_SECONDS;
  document.documentElement.style.setProperty('--strip-delay', '-' + offset.toFixed(2) + 's');
})();
