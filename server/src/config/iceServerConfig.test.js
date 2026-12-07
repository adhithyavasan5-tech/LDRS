const test = require('node:test');
const assert = require('node:assert/strict');
const getIceServerConfiguration = require('./iceServerConfig');

test('keeps STUN available and warns when TURN is not configured', () => {
  const configuration = getIceServerConfiguration({});

  assert.equal(configuration.turnConfigured, false);
  assert.equal(configuration.iceServers.length, 2);
  assert.match(configuration.warning, /TURN is not configured/);
});

test('adds configured UDP, TCP, and TLS TURN transports', () => {
  const configuration = getIceServerConfiguration({
    TURN_SERVER_URL: 'turn:relay.example:3478?transport=udp, turn:relay.example:3478?transport=tcp, turns:relay.example:5349?transport=tcp',
    TURN_USERNAME: 'example-user',
    TURN_CREDENTIAL: 'example-credential'
  });

  assert.equal(configuration.turnConfigured, true);
  assert.equal(configuration.warning, null);
  assert.deepEqual(configuration.iceServers[2], {
    urls: [
      'turn:relay.example:3478?transport=udp',
      'turn:relay.example:3478?transport=tcp',
      'turns:relay.example:5349?transport=tcp'
    ],
    username: 'example-user',
    credential: 'example-credential'
  });
});

test('does not expose partial or invalid TURN configuration as usable', () => {
  const configuration = getIceServerConfiguration({
    TURN_SERVER_URL: 'https://relay.example',
    TURN_USERNAME: 'example-user',
    TURN_CREDENTIAL: 'example-credential'
  });

  assert.equal(configuration.turnConfigured, false);
  assert.equal(configuration.iceServers.length, 2);
  assert.match(configuration.warning, /incomplete or invalid/);
  assert.deepEqual(configuration.iceServers, [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' }
  ]);
});
