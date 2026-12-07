import assert from 'node:assert/strict';
import { test } from 'node:test';
import { altitudeGlyphs, flightHud, radarWaypoint, radarZonePixels, readAltitude } from '../src/flight-hud.mjs';
import { altitudeItems, altitudeStripFor, drawDisc, syntheticTemplates, tealPin, zonePink } from './flight-hud-fixture.mjs';

const frame = () => Buffer.alloc(640 * 360 * 3, 95);

test('the waypoint pin around the minimap player marker gives a camera-relative bearing', () => {
  const ahead = frame();
  drawDisc(ahead, 60, 293, 4, tealPin);
  assert.deepEqual(radarWaypoint(ahead), { bearing: 0, edge: true });
  const right = frame();
  drawDisc(right, 106, 337, 4, tealPin);
  const east = radarWaypoint(right);
  assert.ok(Math.abs(east.bearing - 90) <= 1 && east.edge, JSON.stringify(east));
  const nearLeft = frame();
  drawDisc(nearLeft, 40, 318, 4, tealPin);
  const near = radarWaypoint(nearLeft);
  assert.equal(near.edge, false);
  assert.ok(near.bearing < -40 && near.bearing > -50, String(near.bearing));
  assert.equal(radarWaypoint(frame()), null, 'no pin');
  const smear = frame();
  for (let x = 0; x < 110; x++) drawDisc(smear, x, 320, 2, tealPin);
  assert.equal(radarWaypoint(smear), null, 'a teal area is not a pin');
});

test('a drop zone disc on the minimap counts as zone pixels; a marker on the edge does not', () => {
  const edge = frame();
  drawDisc(edge, 106, 300, 4, zonePink);
  assert.ok(radarZonePixels(edge) < 10);
  const zone = frame();
  drawDisc(zone, 60, 320, 8, zonePink);
  assert.ok(radarZonePixels(zone) > 150);
});

test('altitude digits read through glyph templates and refuse unknown glyphs or broken spacing', () => {
  const templates = syntheticTemplates();
  assert.equal(templates.length, 13);
  for (const feet of [7, 90, 435, 1208]) {
    assert.equal(readAltitude(altitudeStripFor(altitudeItems(feet)), templates).value, feet);
  }
  assert.equal(readAltitude(altitudeStripFor(altitudeItems(435)), []).value, null, 'no templates yet');
  assert.equal(readAltitude(altitudeStripFor(['arrow', 2, '4', 6, '3', '5', 3, 'f', 't']), templates).value, null);
  assert.equal(readAltitude(altitudeStripFor(['4', '3', '5', 3, 'f', 't']), templates).value, null, 'missing arrow');
  assert.equal(readAltitude(Buffer.alloc(10), templates).value, null);
  const glyphs = altitudeGlyphs(altitudeStripFor(altitudeItems(435)));
  assert.equal(glyphs.length, 6);
  assert.ok(glyphs.every(glyph => glyph.cells.length === 77));
});

test('flight HUD text reports glyphs for calibration while altitude is unknown', () => {
  const data = frame();
  drawDisc(data, 70, 293, 4, tealPin);
  const hud = flightHud({ format: 'rgb24', data, altitude: altitudeStripFor(altitudeItems(250)) });
  assert.equal(hud.altitude_ft, null);
  assert.equal(hud.altitude_glyphs.length, 6);
  assert.ok(hud.waypoint_bearing_deg > 5 && hud.waypoint_bearing_deg < 20);
  assert.equal(hud.waypoint_beyond_radar, true);
  assert.equal(flightHud({ format: 'jpeg', data: Buffer.alloc(4) }), undefined);
});
