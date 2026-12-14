// DJI WPML KMZ for DJI Fly (Air 3S / RC 2): wpmz/template.kml + wpmz/waylines.wpml.
// Spec: https://developer.dji.com/doc/cloud-api-tutorial/en/api-reference/dji-wpml/
// DJI Fly only flies the 'waypoint' template, heights relative to take-off,
// no interval-photo trigger (photos are explicit takePhoto actions per
// waypoint), ≤200 waypoints, and needs a turn damping distance > 0.
const { createZip, readZip } = require('./zip');
const { AIRFRAMES } = require('./camera');

const NS = 'http://www.dji.com/wpmz/1.0.2';
const esc = (s) => String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
const f = (n, d = 6) => Number(n).toFixed(d).replace(/\.?0+$/, '') || '0';

function headingDji(h) { let x = ((Number(h) + 180) % 360 + 360) % 360 - 180; return Math.round(x); } // -180..180

function missionConfig(plan, af, wps) {
  const p = plan.params;
  return [
    '  <wpml:missionConfig>',
    '    <wpml:flyToWaylineMode>safely</wpml:flyToWaylineMode>',
    '    <wpml:finishAction>' + esc(p.finish_action || 'goHome') + '</wpml:finishAction>',
    '    <wpml:exitOnRCLost>executeLostAction</wpml:exitOnRCLost>',
    '    <wpml:executeRCLostAction>' + (p.rc_lost === 'hover' ? 'hover' : 'goBack') + '</wpml:executeRCLostAction>',
    '    <wpml:takeOffSecurityHeight>' + f(p.takeoff_security_height_m || 30, 1) + '</wpml:takeOffSecurityHeight>',
    '    <wpml:globalTransitionalSpeed>' + f(Math.min(p.speed_ms || 8, 15), 1) + '</wpml:globalTransitionalSpeed>',
    '    <wpml:globalRTHHeight>' + f(Math.min(120, Math.max(30, Math.ceil(Math.max(...wps.map((w) => w.height)) + 10))), 0) + '</wpml:globalRTHHeight>',
    '    <wpml:droneInfo>',
    '      <wpml:droneEnumValue>' + af.droneEnumValue + '</wpml:droneEnumValue>',
    '      <wpml:droneSubEnumValue>' + af.droneSubEnumValue + '</wpml:droneSubEnumValue>',
    '    </wpml:droneInfo>',
    '    <wpml:payloadInfo>',
    '      <wpml:payloadEnumValue>' + af.payloadEnumValue + '</wpml:payloadEnumValue>',
    '      <wpml:payloadPositionIndex>0</wpml:payloadPositionIndex>',
    '    </wpml:payloadInfo>',
    '  </wpml:missionConfig>',
  ].join('\n');
}

function actionsXml(w, idx, isFirst, isLast, capture) {
  const acts = [];
  let aid = 0;
  acts.push('<wpml:action><wpml:actionId>' + (aid++) + '</wpml:actionId><wpml:actionActuatorFunc>gimbalRotate</wpml:actionActuatorFunc><wpml:actionActuatorFuncParam>' +
    '<wpml:gimbalHeadingYawBase>aircraft</wpml:gimbalHeadingYawBase><wpml:gimbalRotateMode>absoluteAngle</wpml:gimbalRotateMode>' +
    '<wpml:gimbalPitchRotateEnable>1</wpml:gimbalPitchRotateEnable><wpml:gimbalPitchRotateAngle>' + f(w.gimbal, 1) + '</wpml:gimbalPitchRotateAngle>' +
    '<wpml:gimbalRollRotateEnable>0</wpml:gimbalRollRotateEnable><wpml:gimbalRollRotateAngle>0</wpml:gimbalRollRotateAngle>' +
    '<wpml:gimbalYawRotateEnable>0</wpml:gimbalYawRotateEnable><wpml:gimbalYawRotateAngle>0</wpml:gimbalYawRotateAngle>' +
    '<wpml:gimbalRotateTimeEnable>0</wpml:gimbalRotateTimeEnable><wpml:gimbalRotateTime>0</wpml:gimbalRotateTime><wpml:payloadPositionIndex>0</wpml:payloadPositionIndex>' +
    '</wpml:actionActuatorFuncParam></wpml:action>');
  if (capture === 'photo' && w.photo) {
    acts.push('<wpml:action><wpml:actionId>' + (aid++) + '</wpml:actionId><wpml:actionActuatorFunc>takePhoto</wpml:actionActuatorFunc><wpml:actionActuatorFuncParam><wpml:payloadPositionIndex>0</wpml:payloadPositionIndex></wpml:actionActuatorFuncParam></wpml:action>');
  }
  if (capture === 'video' && isFirst) acts.push('<wpml:action><wpml:actionId>' + (aid++) + '</wpml:actionId><wpml:actionActuatorFunc>startRecord</wpml:actionActuatorFunc><wpml:actionActuatorFuncParam><wpml:payloadPositionIndex>0</wpml:payloadPositionIndex></wpml:actionActuatorFuncParam></wpml:action>');
  if (capture === 'video' && isLast) acts.push('<wpml:action><wpml:actionId>' + (aid++) + '</wpml:actionId><wpml:actionActuatorFunc>stopRecord</wpml:actionActuatorFunc><wpml:actionActuatorFuncParam><wpml:payloadPositionIndex>0</wpml:payloadPositionIndex></wpml:actionActuatorFuncParam></wpml:action>');
  return '<wpml:actionGroup><wpml:actionGroupId>' + idx + '</wpml:actionGroupId><wpml:actionGroupStartIndex>' + idx + '</wpml:actionGroupStartIndex><wpml:actionGroupEndIndex>' + idx + '</wpml:actionGroupEndIndex>' +
    '<wpml:actionGroupMode>sequence</wpml:actionGroupMode><wpml:actionTrigger><wpml:actionTriggerType>reachPoint</wpml:actionTriggerType></wpml:actionTrigger>' + acts.join('') + '</wpml:actionGroup>';
}

function placemark(w, idx, n, plan, execution) {
  const p = plan.params;
  const stop = p.capture === 'photo' && w.photo;
  const lines = [
    '      <Placemark>',
    '        <Point><coordinates>' + f(w.lon, 8) + ',' + f(w.lat, 8) + '</coordinates></Point>',
    '        <wpml:index>' + idx + '</wpml:index>',
  ];
  if (execution) lines.push('        <wpml:executeHeight>' + f(w.height, 1) + '</wpml:executeHeight>');
  else lines.push('        <wpml:ellipsoidHeight>' + f(w.height, 1) + '</wpml:ellipsoidHeight>', '        <wpml:height>' + f(w.height, 1) + '</wpml:height>', '        <wpml:useGlobalHeight>0</wpml:useGlobalHeight>', '        <wpml:useGlobalSpeed>1</wpml:useGlobalSpeed>', '        <wpml:useGlobalHeadingParam>0</wpml:useGlobalHeadingParam>', '        <wpml:useGlobalTurnParam>0</wpml:useGlobalTurnParam>', '        <wpml:useStraightLine>1</wpml:useStraightLine>');
  lines.push(
    '        <wpml:waypointSpeed>' + f(p.speed_ms, 1) + '</wpml:waypointSpeed>',
    '        <wpml:waypointHeadingParam><wpml:waypointHeadingMode>smoothTransition</wpml:waypointHeadingMode><wpml:waypointHeadingAngle>' + headingDji(w.heading) + '</wpml:waypointHeadingAngle><wpml:waypointPoiPoint>0.000000,0.000000,0.000000</wpml:waypointPoiPoint><wpml:waypointHeadingAngleEnable>1</wpml:waypointHeadingAngleEnable><wpml:waypointHeadingPathMode>followBadArc</wpml:waypointHeadingPathMode></wpml:waypointHeadingParam>',
    '        <wpml:waypointTurnParam><wpml:waypointTurnMode>' + (stop || idx === 0 || idx === n - 1 ? 'toPointAndStopWithDiscontinuityCurvature' : 'toPointAndPassWithContinuityCurvature') + '</wpml:waypointTurnMode><wpml:waypointTurnDampingDist>0.2</wpml:waypointTurnDampingDist></wpml:waypointTurnParam>',
    '        <wpml:gimbalPitchAngle>' + f(w.gimbal, 1) + '</wpml:gimbalPitchAngle>',
    '        ' + actionsXml(w, idx, idx === 0, idx === n - 1, p.capture),
    '      </Placemark>');
  return lines.join('\n');
}

function buildWpml(plan, partIndex = 0) {
  const af = AIRFRAMES[plan.params.airframe] || AIRFRAMES.air3s;
  const part = plan.parts?.[partIndex] || { from: 0, to: plan.waypoints.length - 1 };
  const wps = plan.waypoints.slice(part.from, part.to + 1);
  if (wps.length > af.maxWaypoints) throw new Error('Too many waypoints for DJI Fly: ' + wps.length);
  const now = Date.now();
  const head = '<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:wpml="' + NS + '">\n<Document>';
  const template = [head,
    '  <wpml:author>search.wispayr.online</wpml:author>',
    '  <wpml:createTime>' + now + '</wpml:createTime>',
    '  <wpml:updateTime>' + now + '</wpml:updateTime>',
    missionConfig(plan, af, wps),
    '  <Folder>',
    '    <wpml:templateType>waypoint</wpml:templateType>',
    '    <wpml:templateId>0</wpml:templateId>',
    '    <wpml:waylineCoordinateSysParam><wpml:coordinateMode>WGS84</wpml:coordinateMode><wpml:heightMode>relativeToStartPoint</wpml:heightMode></wpml:waylineCoordinateSysParam>',
    '    <wpml:autoFlightSpeed>' + f(plan.params.speed_ms, 1) + '</wpml:autoFlightSpeed>',
    '    <wpml:globalHeight>' + f(plan.params.altitude_agl_m, 1) + '</wpml:globalHeight>',
    '    <wpml:caliFlightEnable>0</wpml:caliFlightEnable>',
    '    <wpml:gimbalPitchMode>usePointSetting</wpml:gimbalPitchMode>',
    '    <wpml:globalWaypointHeadingParam><wpml:waypointHeadingMode>followWayline</wpml:waypointHeadingMode><wpml:waypointHeadingAngle>0</wpml:waypointHeadingAngle><wpml:waypointPoiPoint>0.000000,0.000000,0.000000</wpml:waypointPoiPoint><wpml:waypointHeadingPathMode>followBadArc</wpml:waypointHeadingPathMode><wpml:waypointHeadingPoiIndex>0</wpml:waypointHeadingPoiIndex></wpml:globalWaypointHeadingParam>',
    '    <wpml:globalWaypointTurnMode>toPointAndStopWithDiscontinuityCurvature</wpml:globalWaypointTurnMode>',
    '    <wpml:globalUseStraightLine>1</wpml:globalUseStraightLine>',
    ...wps.map((w, i) => placemark(w, i, wps.length, plan, false)),
    '    <wpml:payloadParam><wpml:payloadPositionIndex>0</wpml:payloadPositionIndex></wpml:payloadParam>',
    '  </Folder>',
    '</Document>\n</kml>\n'].join('\n');
  const waylines = [head,
    missionConfig(plan, af, wps),
    '  <Folder>',
    '    <wpml:templateId>0</wpml:templateId>',
    '    <wpml:executeHeightMode>relativeToStartPoint</wpml:executeHeightMode>',
    '    <wpml:waylineId>0</wpml:waylineId>',
    '    <wpml:distance>' + Math.round(plan.parts?.[partIndex]?.distance_m ?? plan.stats.distance_m) + '</wpml:distance>',
    '    <wpml:duration>' + Math.round(plan.parts?.[partIndex]?.est_time_s ?? plan.stats.est_time_s) + '</wpml:duration>',
    '    <wpml:autoFlightSpeed>' + f(plan.params.speed_ms, 1) + '</wpml:autoFlightSpeed>',
    ...wps.map((w, i) => placemark(w, i, wps.length, plan, true)),
    '  </Folder>',
    '</Document>\n</kml>\n'].join('\n');
  return { template, waylines, count: wps.length };
}

function buildKmz(plan, partIndex = 0) {
  const { template, waylines } = buildWpml(plan, partIndex);
  return createZip([{ name: 'wpmz/template.kml', data: template }, { name: 'wpmz/waylines.wpml', data: waylines }]);
}

// Structural validation against the WPML spec + DJI Fly limits.
function validateKmz(buf) {
  const errors = [];
  let entries;
  try { entries = readZip(buf); } catch (e) { return { ok: false, errors: ['zip: ' + e.message] }; }
  const names = entries.map((e) => e.name);
  for (const req of ['wpmz/template.kml', 'wpmz/waylines.wpml']) if (!names.includes(req)) errors.push('missing ' + req);
  for (const n of names) if (!/^wpmz\/(template\.kml|waylines\.wpml|res\/.+)$/.test(n)) errors.push('unexpected entry ' + n);
  const get = (n) => entries.find((e) => e.name === n)?.data.toString('utf8') || '';
  const tpl = get('wpmz/template.kml'), wl = get('wpmz/waylines.wpml');
  const result = { ok: false, errors, waypoints: 0 };
  for (const [label, xml] of [['template.kml', tpl], ['waylines.wpml', wl]]) {
    if (!xml) continue;
    if (!xml.startsWith('<?xml')) errors.push(label + ': missing XML declaration');
    if (!xml.includes('xmlns:wpml="' + NS + '"')) errors.push(label + ': wrong/missing wpml namespace');
    const wf = wellFormed(xml); if (wf) errors.push(label + ': ' + wf);
    for (const tag of ['wpml:missionConfig', 'wpml:flyToWaylineMode', 'wpml:finishAction', 'wpml:exitOnRCLost', 'wpml:droneInfo', 'wpml:droneEnumValue', 'wpml:takeOffSecurityHeight', 'wpml:globalTransitionalSpeed', 'Folder', 'wpml:templateId']) {
      if (!xml.includes('<' + tag + '>')) errors.push(label + ': missing <' + tag + '>');
    }
    const pms = xml.split('<Placemark>').slice(1);
    if (!pms.length) errors.push(label + ': no waypoints');
    if (pms.length > 200) errors.push(label + ': ' + pms.length + ' waypoints (DJI Fly max 200)');
    pms.forEach((pm, i) => {
      const idx = /<wpml:index>(\d+)<\/wpml:index>/.exec(pm);
      if (!idx || Number(idx[1]) !== i) errors.push(label + ': waypoint ' + i + ' index out of sequence');
      const c = /<coordinates>\s*(-?[\d.]+),(-?[\d.]+)\s*<\/coordinates>/.exec(pm);
      if (!c || Math.abs(+c[1]) > 180 || Math.abs(+c[2]) > 90) errors.push(label + ': waypoint ' + i + ' bad coordinates');
      const damp = /<wpml:waypointTurnDampingDist>([\d.]+)</.exec(pm);
      if (damp && !(Number(damp[1]) > 0)) errors.push(label + ': waypoint ' + i + ' turn damping must be > 0');
      if (label === 'waylines.wpml' && !/<wpml:executeHeight>-?[\d.]+<\/wpml:executeHeight>/.test(pm)) errors.push(label + ': waypoint ' + i + ' missing executeHeight');
    });
    if (label === 'template.kml') {
      if (!/<wpml:templateType>waypoint<\/wpml:templateType>/.test(xml)) errors.push('template.kml: DJI Fly needs templateType waypoint');
      if (!/<wpml:heightMode>relativeToStartPoint<\/wpml:heightMode>/.test(xml)) errors.push('template.kml: heightMode must be relativeToStartPoint for DJI Fly');
    } else {
      if (!/<wpml:executeHeightMode>(WGS84|relativeToStartPoint|realTimeFollowSurface)<\/wpml:executeHeightMode>/.test(xml)) errors.push('waylines.wpml: missing/invalid executeHeightMode');
      if (!xml.includes('<wpml:waylineId>')) errors.push('waylines.wpml: missing waylineId');
      result.waypoints = pms.length;
    }
  }
  const nt = (tpl.match(/<Placemark>/g) || []).length, nw = (wl.match(/<Placemark>/g) || []).length;
  if (tpl && wl && nt !== nw) errors.push('template has ' + nt + ' waypoints, waylines has ' + nw);
  result.ok = errors.length === 0;
  return result;
}

// Tiny tag-balance check (no attributes with '>' in values in our output).
function wellFormed(xml) {
  const stack = [];
  const re = /<(\/?)([A-Za-z_][\w:.-]*)([^>]*?)(\/?)>/g;
  let m;
  const body = xml.replace(/<\?[^>]*\?>/g, '').replace(/<!--[\s\S]*?-->/g, '');
  while ((m = re.exec(body))) {
    const [, close, name, , self] = m;
    if (self) continue;
    if (close) { const top = stack.pop(); if (top !== name) return 'mismatched </' + name + '> (open <' + top + '>)'; }
    else stack.push(name);
  }
  return stack.length ? 'unclosed <' + stack[stack.length - 1] + '>' : null;
}

module.exports = { buildWpml, buildKmz, validateKmz, wellFormed, NS };
