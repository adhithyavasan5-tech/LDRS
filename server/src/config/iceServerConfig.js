const getIceServerConfiguration = (env = process.env) => {
  const iceServers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' }
  ];
  const turnUrls = (env.TURN_SERVER_URL || '')
    .split(',')
    .map((url) => url.trim())
    .filter(Boolean);
  const username = env.TURN_USERNAME?.trim();
  const credential = env.TURN_CREDENTIAL?.trim();

  if (!turnUrls.length && !username && !credential) {
    return {
      iceServers,
      turnConfigured: false,
      warning: 'TURN is not configured. Calls may fail on restrictive networks.'
    };
  }

  if (
    !turnUrls.length ||
    !username ||
    !credential ||
    turnUrls.some((url) => !/^turns?:[^\s]+$/i.test(url))
  ) {
    return {
      iceServers,
      turnConfigured: false,
      warning: 'TURN configuration is incomplete or invalid; check TURN_SERVER_URL, TURN_USERNAME, and TURN_CREDENTIAL.'
    };
  }

  iceServers.push({
    urls: turnUrls,
    username,
    credential
  });

  return { iceServers, turnConfigured: true, warning: null };
};

module.exports = getIceServerConfiguration;
