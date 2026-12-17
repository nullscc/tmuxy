import { afterEach, describe, expect, it } from 'vitest';
import { loadPhoneZoomPref, savePhoneZoomPref } from '../prefs';

describe('the phone zoom kept per device', () => {
  afterEach(() => localStorage.clear());

  it('recovers the old zoom without bringing back the old sheet', () => {
    expect(loadPhoneZoomPref()).toBe(1);
    localStorage.setItem('tmuxy-phone-split', '{"zoom":1.75,"collapsed":true}');
    expect(loadPhoneZoomPref()).toBe(1.75);
    savePhoneZoomPref(2);
    expect(loadPhoneZoomPref()).toBe(2);
  });

  it.each(['not json', '{"zoom":0.25}', '{"zoom":1e999}', '{"zoom":"2"}'])(
    'uses the default for an invalid zoom: %s',
    (stored) => {
      localStorage.setItem('tmuxy-phone-split', stored);
      expect(loadPhoneZoomPref()).toBe(1);
    },
  );
});
