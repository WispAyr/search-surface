// Camera profiles for drone mission planning.
// Air 3S figures: 1-inch 50 MP wide camera, 13.10 x 9.80 mm sensor, 9.10 mm
// focal length (24 mm equiv). The 70 mm medium tele is 1/1.3-inch 48 MP.
// Mapping is planned in 12 MP mode (4032 x 3024): the 50 MP mode can't keep up
// with a photo every couple of seconds. Values derived from DJI's published
// specs/FOV, so treat GSD as +/- a few per cent.
const CAMERAS = {
  'air3s-wide': {
    id: 'air3s-wide', label: 'DJI Air 3S — 1" wide (24 mm), 12 MP mode',
    sensorWidthMm: 13.10, sensorHeightMm: 9.80, focalLengthMm: 9.10,
    imageWidthPx: 4032, imageHeightPx: 3024, minPhotoIntervalS: 2.0,
  },
  'air3s-wide-50mp': {
    id: 'air3s-wide-50mp', label: 'DJI Air 3S — 1" wide (24 mm), 50 MP mode',
    sensorWidthMm: 13.10, sensorHeightMm: 9.80, focalLengthMm: 9.10,
    imageWidthPx: 8192, imageHeightPx: 6144, minPhotoIntervalS: 5.0,
  },
  'air3s-tele': {
    id: 'air3s-tele', label: 'DJI Air 3S — 70 mm medium tele, 12 MP mode',
    sensorWidthMm: 9.6, sensorHeightMm: 7.2, focalLengthMm: 18.4,
    imageWidthPx: 4032, imageHeightPx: 3024, minPhotoIntervalS: 2.0,
  },
};

// DJI Fly mission envelope for the Air 3S.
const AIRFRAMES = {
  'air3s': {
    id: 'air3s', label: 'DJI Air 3S', defaultCamera: 'air3s-wide',
    ratedFlightMin: 45, plannedFlightMin: 31, // plan within ~70% of rated
    maxSpeedMs: 15, maxWaypoints: 200, climbMs: 5, descendMs: 4,
    maxWindMs: 12, // DJI spec: max wind speed resistance 12 m/s
    // DJI Fly droneInfo. 68/0 is the value DJI Fly writes in consumer KMZs the
    // community has inspected; verify against a placeholder made on the RC 2.
    droneEnumValue: Number(process.env.DJI_FLY_DRONE_ENUM || 68),
    droneSubEnumValue: Number(process.env.DJI_FLY_DRONE_SUB_ENUM || 0),
    payloadEnumValue: Number(process.env.DJI_FLY_PAYLOAD_ENUM || 68),
  },
};

function footprint(cam, heightM) {
  return {
    widthM: (cam.sensorWidthMm * heightM) / cam.focalLengthMm,
    heightM: (cam.sensorHeightMm * heightM) / cam.focalLengthMm,
  };
}
function gsdCm(cam, heightM) {
  return ((cam.sensorWidthMm * heightM) / (cam.focalLengthMm * cam.imageWidthPx)) * 100;
}
function heightForGsd(cam, gsdCmPx) {
  return (gsdCmPx / 100) * cam.focalLengthMm * cam.imageWidthPx / cam.sensorWidthMm;
}

module.exports = { CAMERAS, AIRFRAMES, footprint, gsdCm, heightForGsd };
