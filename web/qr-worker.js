'use strict';

/*
 * QR 코드 해석 워커. 화면이 버벅이지 않도록 메인 스레드 밖에서 돌린다.
 * 받는 것: { id, width, height, buffer }  (RGBA 픽셀)
 * 보내는 것: { id, data, location } 또는 { id, data: null }
 */

importScripts('vendor/jsQR.min.js');

self.onmessage = (e) => {
  const { id, width, height, buffer } = e.data;
  let result = null;
  try {
    const pixels = new Uint8ClampedArray(buffer);
    result = self.jsQR(pixels, width, height, { inversionAttempts: 'attemptBoth' });
  } catch (_) { /* 무시 */ }
  if (result && result.data) {
    self.postMessage({ id, data: result.data, location: result.location, width, height });
  } else {
    self.postMessage({ id, data: null });
  }
};
