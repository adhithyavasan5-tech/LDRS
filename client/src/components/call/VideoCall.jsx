import { useEffect, useRef, useState } from 'react';
import {
  Video,
  VideoOff,
  Mic,
  MicOff,
  PhoneOff,
  SwitchCamera,
} from 'lucide-react';

const VideoCall = ({ socket, roomCode, partnerConnected, callInitiator }) => {
  const localVideoRef = useRef(null);
  const remoteVideoRef = useRef(null);

  const peerConnectionRef = useRef(null);
  const localStreamRef = useRef(null);
  const remoteStreamRef = useRef(null);
  const pendingMediaStreamsRef = useRef(new Set());
  const mediaPromiseRef = useRef(null);
  const mediaRequestIdRef = useRef(0);
  const isMountedRef = useRef(false);
  const iceCandidateQueuesRef = useRef(new Map());
  const iceServersRef = useRef([]);
  const iceConfigPromiseRef = useRef(null);
  const callIdRef = useRef(null);
  const callGenerationRef = useRef(0);
  const isInitiatorRef = useRef(false);
  const restartAttemptsRef = useRef(0);
  const restartInProgressRef = useRef(false);
  const reconnectTimerRef = useRef(null);
  const gatheringTimerRef = useRef(null);
  const signalingTimerRef = useRef(null);
  const previousPartnerConnectedRef = useRef(false);

  const [cameraOn, setCameraOn] = useState(false);
  const [micOn, setMicOn] = useState(false);
  const [callActive, setCallActive] = useState(false);
  const [callStatus, setCallStatus] = useState('idle');
  const callStatusRef = useRef('idle');
  const [turnConfigured, setTurnConfigured] = useState(null);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [availableCameras, setAvailableCameras] = useState([]);
  const [facingMode, setFacingMode] = useState('user');
  const [switchingCamera, setSwitchingCamera] = useState(false);

  const updateCallStatus = (status) => {
    callStatusRef.current = status;
    setCallStatus(status);
  };

  // ---------------------------------------------------------
  // WebRTC configuration
  // ---------------------------------------------------------

  const defaultIceServers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ];

  const clearRecoveryTimers = () => {
    clearTimeout(reconnectTimerRef.current);
    clearTimeout(gatheringTimerRef.current);
    clearTimeout(signalingTimerRef.current);
    reconnectTimerRef.current = null;
    gatheringTimerRef.current = null;
    signalingTimerRef.current = null;
  };

  const loadIceConfiguration = async () => {
    if (iceConfigPromiseRef.current) {
      return iceConfigPromiseRef.current;
    }

    const generation = callGenerationRef.current;
    const request = new Promise((resolve, reject) => {
      if (!socket?.connected) {
        reject(new Error('Signaling is disconnected. Reconnect before starting the call.'));
        return;
      }

      socket.timeout(6000).emit('call:ice-config', { roomCode }, (timeoutError, config) => {
        if (generation !== callGenerationRef.current) {
          reject(new Error('Call ended before network configuration completed.'));
          return;
        }
        if (timeoutError) {
          reject(new Error('Unable to load call network configuration. Check your connection and retry.'));
          return;
        }
        if (config?.error) {
          reject(new Error(config.error));
          return;
        }
        if (!Array.isArray(config?.iceServers) || config.iceServers.length === 0) {
          reject(new Error('The server returned no ICE servers. Check the call server configuration.'));
          return;
        }

        iceServersRef.current = config.iceServers;
        const hasTurn = config.iceServers.some((server) => {
          const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
          return urls.some((url) => typeof url === 'string' && /^turns?:/i.test(url));
        });
        setTurnConfigured(hasTurn);
        setNotice(config.warning || null);
        resolve(config.iceServers);
      });
    });

    iceConfigPromiseRef.current = request;
    try {
      return await request;
    } finally {
      if (iceConfigPromiseRef.current === request) {
        iceConfigPromiseRef.current = null;
      }
    }
  };

  // ---------------------------------------------------------
  // Create Peer Connection
  // ---------------------------------------------------------

  const createPeerConnection = () => {
    if (peerConnectionRef.current) {
      return peerConnectionRef.current;
    }

    if (typeof RTCPeerConnection === 'undefined') {
      throw new Error('This browser does not support real-time video calls.');
    }

    const pc = new RTCPeerConnection({
      iceServers: iceServersRef.current.length ? iceServersRef.current : defaultIceServers,
      iceCandidatePoolSize: 4,
    });

    peerConnectionRef.current = pc;

    // Keep one remote stream and deduplicate tracks across repeated ontrack events.
    pc.ontrack = (event) => {
      if (!isMountedRef.current || peerConnectionRef.current !== pc) {
        event.track.stop();
        return;
      }

      if (!remoteStreamRef.current) {
        remoteStreamRef.current = new MediaStream();
      }
      if (!remoteStreamRef.current.getTracks().some((track) => track.id === event.track.id)) {
        remoteStreamRef.current.addTrack(event.track);
      }

      if (remoteVideoRef.current) {
        remoteVideoRef.current.srcObject = remoteStreamRef.current;
        remoteVideoRef.current
          .play()
          .catch((err) => {
            console.warn('[WebRTC] Remote video autoplay:', err);
          });
      }

      event.track.addEventListener('ended', () => {
        remoteStreamRef.current?.removeTrack(event.track);
      }, { once: true });
    };

    pc.onicecandidate = (event) => {
      if (
        !event.candidate ||
        !callIdRef.current ||
        !isMountedRef.current ||
        peerConnectionRef.current !== pc
      ) return;

      socket?.emit('call:ice-candidate', {
        roomCode,
        callId: callIdRef.current,
        candidate: event.candidate,
      });
    };

    pc.onsignalingstatechange = () => {
      console.log('[WebRTC] Signaling state:', pc.signalingState);
    };

    pc.onicegatheringstatechange = () => {
      if (peerConnectionRef.current !== pc) return;
      console.log('[WebRTC] ICE gathering state:', pc.iceGatheringState);
      if (pc.iceGatheringState === 'gathering') {
        clearTimeout(gatheringTimerRef.current);
        gatheringTimerRef.current = setTimeout(() => {
          if (
            peerConnectionRef.current === pc &&
            pc.iceGatheringState === 'gathering' &&
            pc.connectionState !== 'connected'
          ) {
            updateCallStatus('reconnecting');
            attemptIceRestart(pc);
          }
        }, 20000);
      } else if (pc.iceGatheringState === 'complete') {
        clearTimeout(gatheringTimerRef.current);
        gatheringTimerRef.current = null;
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (peerConnectionRef.current !== pc) return;
      console.log('[WebRTC] ICE connection state:', pc.iceConnectionState);
      if (pc.iceConnectionState === 'failed') {
        attemptIceRestart(pc);
      } else if (pc.iceConnectionState === 'disconnected') {
        updateCallStatus('reconnecting');
      }
    };

    pc.onconnectionstatechange = () => {
      if (peerConnectionRef.current !== pc) return;
      console.log('[WebRTC] Connection state:', pc.connectionState);

      if (pc.connectionState === 'connected') {
        clearRecoveryTimers();
        restartAttemptsRef.current = 0;
        restartInProgressRef.current = false;
        if (isMountedRef.current) updateCallStatus('connected');
        pc.getStats().then((stats) => {
          const transport = [...stats.values()].find((report) =>
            report.type === 'transport' && report.selectedCandidatePairId
          );
          const pair = transport && stats.get(transport.selectedCandidatePairId);
          const localCandidate = pair && stats.get(pair.localCandidateId);
          const remoteCandidate = pair && stats.get(pair.remoteCandidateId);
          if (pair && localCandidate && remoteCandidate) {
            console.info('[WebRTC] Selected candidate pair:', {
              local: localCandidate.candidateType,
              remote: remoteCandidate.candidateType,
              protocol: localCandidate.protocol,
              state: pair.state,
            });
          }
        }).catch((err) => {
          console.warn('[WebRTC] Could not read selected candidate pair:', err);
        });
      } else if (pc.connectionState === 'connecting') {
        if (isMountedRef.current) updateCallStatus('connecting');
      } else if (pc.connectionState === 'disconnected') {
        if (isMountedRef.current) updateCallStatus('reconnecting');
        if (!reconnectTimerRef.current) {
          reconnectTimerRef.current = setTimeout(() => {
            reconnectTimerRef.current = null;
            attemptIceRestart(pc);
          }, 8000);
        }
      } else if (pc.connectionState === 'failed') {
        updateCallStatus('reconnecting');
        attemptIceRestart(pc);
      }
    };

    return pc;
  };

  // ---------------------------------------------------------
  // Start Camera
  // ---------------------------------------------------------

  const getMediaErrorMessage = (err, device) => {
    if (err?.name === 'NotAllowedError' || err?.name === 'SecurityError') {
      return `Please allow ${device} access in your browser settings, then retry.`;
    }
    if (err?.name === 'NotFoundError' || err?.name === 'DevicesNotFoundError') {
      return `No ${device} was found on this device.`;
    }
    if (err?.name === 'NotReadableError' || err?.name === 'TrackStartError') {
      return `The ${device} is being used by another app. Close it there and retry.`;
    }
    if (err?.name === 'OverconstrainedError') {
      return `The requested ${device} is not available. Try another device.`;
    }
    return `Unable to access the ${device}. Check the device connection and browser permissions, then retry.`;
  };

  const getMediaDevices = () => {
    if (!window.isSecureContext && !['localhost', '127.0.0.1'].includes(window.location.hostname)) {
      throw new Error('Camera and microphone access requires HTTPS. Open this site using a secure connection.');
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('This browser does not support camera and microphone access.');
    }
    return navigator.mediaDevices;
  };

  const refreshCameraList = async () => {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      if (isMountedRef.current) {
        setAvailableCameras(devices.filter((device) => device.kind === 'videoinput'));
      }
    } catch (err) {
      console.warn('[VideoCall] Could not enumerate camera devices:', err);
    }
  };

  const syncTrackToPeerConnection = async (track, stream) => {
    const pc = peerConnectionRef.current;
    if (!pc) return;

    const sender = pc.getSenders().find((item) => item.track?.kind === track.kind);
    if (sender) {
      await sender.replaceTrack(track);
    } else {
      pc.addTrack(track, stream);
      if (pc.remoteDescription && pc.signalingState === 'stable') {
        await createOffer(pc);
      }
    }
  };

  const startCamera = async () => {
    setError(null);
    setNotice(null);
    if (callStatusRef.current === 'idle' || callStatusRef.current === 'ended') {
      updateCallStatus(partnerConnected ? 'connecting' : 'ringing');
    }

    if (localStreamRef.current?.getTracks().length) {
      return localStreamRef.current;
    }

    if (mediaPromiseRef.current) {
      return mediaPromiseRef.current;
    }

    const requestId = ++mediaRequestIdRef.current;
    const request = (async () => {
      let videoStream;
      let audioStream;
      const requestStreams = new Set();
      const stopRequestStreams = () => {
        requestStreams.forEach((stream) => {
          stream.getTracks().forEach((track) => track.stop());
          pendingMediaStreamsRef.current.delete(stream);
        });
        requestStreams.clear();
      };

      try {
        const mediaDevices = getMediaDevices();
        const capture = (constraints) => mediaDevices.getUserMedia(constraints).then((stream) => {
          if (requestId !== mediaRequestIdRef.current || !isMountedRef.current) {
            stream.getTracks().forEach((track) => track.stop());
            return null;
          }
          requestStreams.add(stream);
          pendingMediaStreamsRef.current.add(stream);
          return stream;
        });
        const [videoResult, audioResult] = await Promise.allSettled([
          capture({
            video: { facingMode: { ideal: facingMode } },
            audio: false,
          }),
          capture({ audio: true, video: false }),
        ]);
        videoStream = videoResult.status === 'fulfilled' ? videoResult.value : null;
        audioStream = audioResult.status === 'fulfilled' ? audioResult.value : null;

        if (requestId !== mediaRequestIdRef.current) {
          stopRequestStreams();
          return null;
        }

        const tracks = [
          ...(videoStream?.getVideoTracks() || []),
          ...(audioStream?.getAudioTracks() || []),
        ];

        if (!tracks.length) {
          const cause = videoResult.status === 'rejected' ? videoResult.reason : audioResult.reason;
          throw new Error(getMediaErrorMessage(cause, 'camera or microphone'));
        }

        const stream = new MediaStream(tracks);
        localStreamRef.current = stream;
        requestStreams.forEach((pendingStream) => {
          pendingMediaStreamsRef.current.delete(pendingStream);
        });
        requestStreams.clear();

        if (localVideoRef.current) {
          localVideoRef.current.srcObject = stream;
          await localVideoRef.current.play().catch((err) => {
            console.warn('[VideoCall] Local video autoplay was blocked:', err);
          });
        }

        const hasVideo = stream.getVideoTracks().length > 0;
        const hasAudio = stream.getAudioTracks().length > 0;
        setCameraOn(hasVideo);
        setMicOn(hasAudio);
        setCallActive(true);

        if (!hasVideo) {
          setNotice(getMediaErrorMessage(videoResult.reason, 'camera') + ' You can continue with audio only.');
        } else if (!hasAudio) {
          setNotice(getMediaErrorMessage(audioResult.reason, 'microphone'));
        }

        await refreshCameraList();
        if (requestId !== mediaRequestIdRef.current) return null;
        console.log('[VideoCall] Media started');
        return stream;
      } catch (err) {
        stopRequestStreams();
        if (requestId !== mediaRequestIdRef.current) return null;

        console.error('[VideoCall] Media access error:', err);
        setError(err.message || 'Unable to start the camera or microphone. Check browser permissions and retry.');
        updateCallStatus('failed');
        return null;
      }
    })();

    mediaPromiseRef.current = request;
    request.then(() => {
      if (mediaPromiseRef.current === request) {
        mediaPromiseRef.current = null;
      }
    });
    return request;
  };

  const enableCamera = async () => {
    const requestId = mediaRequestIdRef.current;
    const stream = localStreamRef.current;
    let videoStream;

    try {
      const mediaDevices = getMediaDevices();
      videoStream = await mediaDevices.getUserMedia({
        video: { facingMode: { ideal: facingMode } },
        audio: false,
      });
      const nextTrack = videoStream.getVideoTracks()[0];

      if (
        !nextTrack ||
        !stream ||
        requestId !== mediaRequestIdRef.current ||
        stream !== localStreamRef.current ||
        !isMountedRef.current
      ) {
        videoStream.getTracks().forEach((track) => track.stop());
        if (requestId === mediaRequestIdRef.current && isMountedRef.current) {
          throw new Error('No camera is available to start.');
        }
        return;
      }

      const oldTrack = stream.getVideoTracks()[0];
      await syncTrackToPeerConnection(nextTrack, stream);
      if (
        requestId !== mediaRequestIdRef.current ||
        stream !== localStreamRef.current ||
        !isMountedRef.current
      ) {
        nextTrack.stop();
        return;
      }
      if (oldTrack) {
        stream.removeTrack(oldTrack);
        oldTrack.stop();
      }
      stream.addTrack(nextTrack);
      setCameraOn(true);
      setNotice(null);
      setError(null);
      if (localVideoRef.current) {
        localVideoRef.current.srcObject = stream;
        await localVideoRef.current.play().catch((err) => {
          console.warn('[VideoCall] Local video autoplay was blocked:', err);
        });
      }
      await refreshCameraList();
    } catch (err) {
      videoStream?.getTracks().forEach((track) => {
        if (track.readyState !== 'ended' && !localStreamRef.current?.getTracks().includes(track)) {
          track.stop();
        }
      });
      if (!isMountedRef.current) return;
      console.error('[VideoCall] Camera retry failed:', err);
      setNotice(err.message || getMediaErrorMessage(err, 'camera'));
    }
  };

  const enableMicrophone = async () => {
    const requestId = mediaRequestIdRef.current;
    const stream = localStreamRef.current;
    let audioStream;

    try {
      const mediaDevices = getMediaDevices();
      if (!stream) return;

      audioStream = await mediaDevices.getUserMedia({ audio: true, video: false });
      const track = audioStream.getAudioTracks()[0];
      if (
        !track ||
        requestId !== mediaRequestIdRef.current ||
        stream !== localStreamRef.current ||
        !isMountedRef.current
      ) {
        audioStream.getTracks().forEach((item) => item.stop());
        if (requestId === mediaRequestIdRef.current && isMountedRef.current) {
          throw new Error('No microphone is available to start.');
        }
        return;
      }

      await syncTrackToPeerConnection(track, stream);
      if (
        requestId !== mediaRequestIdRef.current ||
        stream !== localStreamRef.current ||
        !isMountedRef.current
      ) {
        track.stop();
        return;
      }
      stream.addTrack(track);
      setMicOn(true);
      setNotice(null);
    } catch (err) {
      audioStream?.getTracks().forEach((track) => {
        if (track.readyState !== 'ended' && !localStreamRef.current?.getTracks().includes(track)) {
          track.stop();
        }
      });
      if (!isMountedRef.current) return;
      console.error('[VideoCall] Microphone retry failed:', err);
      setNotice(getMediaErrorMessage(err, 'microphone'));
    }
  };

  const switchCamera = async () => {
    if (switchingCamera || !localStreamRef.current) return;

    setSwitchingCamera(true);
    try {
      const cameras = availableCameras.length
        ? availableCameras
        : (await navigator.mediaDevices.enumerateDevices()).filter((device) => device.kind === 'videoinput');
      const currentTrack = localStreamRef.current.getVideoTracks()[0];
      if (!currentTrack) {
        await enableCamera();
        return;
      }

      const currentIndex = cameras.findIndex((device) => device.deviceId === currentTrack.getSettings().deviceId);
      const nextCamera = cameras.length > 1 ? cameras[(currentIndex + 1 + cameras.length) % cameras.length] : null;
      const nextFacingMode = facingMode === 'user' ? 'environment' : 'user';
      const constraints = nextCamera
        ? { deviceId: { exact: nextCamera.deviceId } }
        : { facingMode: { ideal: nextFacingMode } };
      const requestId = mediaRequestIdRef.current;
      const nextStream = await getMediaDevices().getUserMedia({ video: constraints, audio: false });
      const nextTrack = nextStream.getVideoTracks()[0];
      if (
        !nextTrack ||
        requestId !== mediaRequestIdRef.current ||
        !isMountedRef.current ||
        localStreamRef.current === null
      ) {
        nextStream.getTracks().forEach((track) => track.stop());
        return;
      }
      if (
        !nextCamera &&
        currentTrack.getSettings().deviceId &&
        nextTrack.getSettings().deviceId === currentTrack.getSettings().deviceId
      ) {
        nextStream.getTracks().forEach((track) => track.stop());
        setNotice('This device or browser does not expose another camera.');
        return;
      }
      await syncTrackToPeerConnection(nextTrack, localStreamRef.current);
      if (
        requestId !== mediaRequestIdRef.current ||
        !isMountedRef.current ||
        localStreamRef.current === null
      ) {
        nextTrack.stop();
        return;
      }
      localStreamRef.current.removeTrack(currentTrack);
      localStreamRef.current.addTrack(nextTrack);
      currentTrack.stop();
      setFacingMode(nextFacingMode);
      setNotice(null);
      if (localVideoRef.current) {
        localVideoRef.current.srcObject = localStreamRef.current;
        await localVideoRef.current.play().catch((err) => {
          console.warn('[VideoCall] Local video autoplay was blocked:', err);
        });
      }
      await refreshCameraList();
    } catch (err) {
      if (!isMountedRef.current) return;
      console.error('[VideoCall] Camera switch failed:', err);
      setNotice(getMediaErrorMessage(err, 'camera'));
    } finally {
      setSwitchingCamera(false);
    }
  };

  // ---------------------------------------------------------
  // Add Local Tracks to Peer Connection
  // ---------------------------------------------------------

  const addLocalTracks = async (pc) => {
    const stream = localStreamRef.current;

    if (!stream) return;

    const existingSenders = pc
      .getSenders()
      .map((sender) => sender.track);

    stream.getTracks().forEach((track) => {
      if (!existingSenders.includes(track)) {
        pc.addTrack(track, stream);
      }
    });
  };

  const generateCallId = () => (
    window.crypto?.randomUUID?.() ||
    `${Date.now()}-${Math.random().toString(36).slice(2)}`
  );

  const flushIceCandidates = async (pc, callId) => {
    const queued = iceCandidateQueuesRef.current.get(callId) || [];
    iceCandidateQueuesRef.current.delete(callId);
    const remoteUfrags = [...(pc.remoteDescription?.sdp || '').matchAll(/^a=ice-ufrag:(.+)$/gm)]
      .map((match) => match[1].trim());

    for (const candidate of queued) {
      const candidateUfrag = candidate.usernameFragment ||
        candidate.candidate?.match(/(?:^|\s)ufrag\s+(\S+)/)?.[1];
      if (candidateUfrag && remoteUfrags.length && !remoteUfrags.includes(candidateUfrag)) {
        continue;
      }
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (err) {
        console.warn('[WebRTC] Could not add queued ICE candidate:', err);
      }
    }
  };

  // ---------------------------------------------------------
  // Create Offer
  // ---------------------------------------------------------

  const createOffer = async (pc, options = {}) => {
    const generation = callGenerationRef.current;
    try {
      if (!callIdRef.current) {
        callIdRef.current = generateCallId();
      }
      const callId = callIdRef.current;
      if (!pc) await loadIceConfiguration();
      if (
        !isMountedRef.current ||
        generation !== callGenerationRef.current ||
        callId !== callIdRef.current
      ) return;
      const activePeerConnection = pc || createPeerConnection();
      if (activePeerConnection.signalingState !== 'stable') return;

      console.log('[WebRTC] Creating offer');

      await addLocalTracks(activePeerConnection);

      const offer = await activePeerConnection.createOffer(options);

      await activePeerConnection.setLocalDescription(offer);
      if (
        !isMountedRef.current ||
        generation !== callGenerationRef.current ||
        callId !== callIdRef.current ||
        activePeerConnection !== peerConnectionRef.current
      ) return;

      socket?.emit('call:offer', {
        roomCode,
        callId,
        offer,
      });

      updateCallStatus(options.iceRestart ? 'reconnecting' : 'ringing');
      console.log('[WebRTC] Offer sent');
    } catch (err) {
      console.error('[WebRTC] Offer error:', err);
      restartInProgressRef.current = false;
      if (isMountedRef.current && generation === callGenerationRef.current) {
        setNotice(err.message || 'Unable to start the call. Check browser support and try again.');
        updateCallStatus('failed');
      }
    }
  };

  const attemptIceRestart = async (pc, manual = false) => {
    if (
      !pc ||
      pc !== peerConnectionRef.current ||
      pc.connectionState === 'closed' ||
      !callIdRef.current ||
      !isMountedRef.current
    ) {
      return;
    }

    const generation = callGenerationRef.current;
    if (restartAttemptsRef.current >= 1 && !manual) {
      updateCallStatus('failed');
      setNotice('The call could not reconnect. Retry the call or end it.');
      return;
    }

    if (restartInProgressRef.current) return;

    restartAttemptsRef.current += 1;
    restartInProgressRef.current = true;
    updateCallStatus('reconnecting');

    if (!isInitiatorRef.current) {
      socket?.emit('call:restart-request', {
        roomCode,
        callId: callIdRef.current,
      });
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = setTimeout(() => {
        reconnectTimerRef.current = null;
        if (pc.connectionState !== 'connected') {
          restartInProgressRef.current = false;
          updateCallStatus('failed');
          setNotice('The call could not reconnect. Retry the call or end it.');
        }
      }, 12000);
      return;
    }

    try {
      await loadIceConfiguration();
      if (
        generation !== callGenerationRef.current ||
        pc !== peerConnectionRef.current
      ) return;
      pc.setConfiguration({
        ...pc.getConfiguration(),
        iceServers: iceServersRef.current,
      });
      pc.restartIce();
      await createOffer(pc, { iceRestart: true });
    } catch (err) {
      console.error('[WebRTC] ICE restart failed:', err);
      restartInProgressRef.current = false;
      if (generation === callGenerationRef.current) {
        updateCallStatus('failed');
        setNotice(err.message || 'The call could not reconnect. Retry the call or end it.');
      }
    }
  };

  const startOutgoingCall = async () => {
    const generation = callGenerationRef.current;
    isInitiatorRef.current = true;
    restartAttemptsRef.current = 0;
    setError(null);
    updateCallStatus('connecting');

    const stream = await startCamera();
    if (
      !stream ||
      !isMountedRef.current ||
      generation !== callGenerationRef.current ||
      !isInitiatorRef.current
    ) return;

    if (!callIdRef.current) {
      callIdRef.current = generateCallId();
      iceCandidateQueuesRef.current.clear();
    }

    try {
      await loadIceConfiguration();
      if (
        !isMountedRef.current ||
        generation !== callGenerationRef.current ||
        !isInitiatorRef.current
      ) return;
      const pc = createPeerConnection();
      await addLocalTracks(pc);
      await createOffer(pc);
    } catch (err) {
      console.error('[WebRTC] Could not start call:', err);
      if (generation === callGenerationRef.current && isMountedRef.current) {
        setNotice(err.message || 'Unable to start the call. Check your connection and retry.');
        updateCallStatus('failed');
      }
    }
  };

  const startNewCall = async () => {
    callGenerationRef.current += 1;
    if (peerConnectionRef.current) {
      peerConnectionRef.current.close();
      peerConnectionRef.current = null;
    }
    remoteStreamRef.current?.getTracks().forEach((track) => track.stop());
    remoteStreamRef.current = null;
    if (remoteVideoRef.current) remoteVideoRef.current.srcObject = null;
    clearRecoveryTimers();
    callIdRef.current = generateCallId();
    iceConfigPromiseRef.current = null;
    iceCandidateQueuesRef.current.clear();
    restartAttemptsRef.current = 0;
    restartInProgressRef.current = false;
    await startOutgoingCall();
  };

  // ---------------------------------------------------------
  // Handle Offer
  // ---------------------------------------------------------

  const handleOffer = async (data) => {
    try {
      if (!data?.callId || !data.offer?.sdp) return;
      if (data.callId !== callIdRef.current) {
        if (
          callIdRef.current &&
          callStatusRef.current !== 'failed' &&
          callStatusRef.current !== 'ended'
        ) {
          console.warn('[WebRTC] Ignoring offer for a different active call');
          return;
        }
        if (peerConnectionRef.current) {
          peerConnectionRef.current.close();
          peerConnectionRef.current = null;
        }
        clearRecoveryTimers();
        remoteStreamRef.current?.getTracks().forEach((track) => track.stop());
        remoteStreamRef.current = null;
        if (remoteVideoRef.current) remoteVideoRef.current.srcObject = null;
        callGenerationRef.current += 1;
        callIdRef.current = data.callId;
        iceConfigPromiseRef.current = null;
        restartAttemptsRef.current = 0;
        restartInProgressRef.current = false;
        isInitiatorRef.current = false;
      }

      const generation = callGenerationRef.current;
      console.log('[WebRTC] Offer received');
      updateCallStatus('connecting');

      const stream = await startCamera();

      if (
        !stream ||
        !isMountedRef.current ||
        generation !== callGenerationRef.current ||
        data.callId !== callIdRef.current
      ) return;

      await loadIceConfiguration();
      if (
        !isMountedRef.current ||
        generation !== callGenerationRef.current ||
        data.callId !== callIdRef.current
      ) return;
      const pc = peerConnectionRef.current || createPeerConnection();
      if (pc.remoteDescription) {
        pc.setConfiguration({
          ...pc.getConfiguration(),
          iceServers: iceServersRef.current,
        });
      }

      await addLocalTracks(pc);

      await pc.setRemoteDescription(new RTCSessionDescription(data.offer));
      if (
        !isMountedRef.current ||
        generation !== callGenerationRef.current ||
        data.callId !== callIdRef.current ||
        peerConnectionRef.current !== pc
      ) return;
      await flushIceCandidates(pc, data.callId);

      const answer = await pc.createAnswer();

      await pc.setLocalDescription(answer);
      if (
        !isMountedRef.current ||
        generation !== callGenerationRef.current ||
        data.callId !== callIdRef.current ||
        peerConnectionRef.current !== pc
      ) return;

      socket?.emit('call:answer', {
        roomCode,
        callId: data.callId,
        answer,
      });

      console.log('[WebRTC] Answer sent');
    } catch (err) {
      console.error('[WebRTC] Handle offer error:', err);
      if (isMountedRef.current && data?.callId === callIdRef.current) {
        setNotice(err.message || 'Unable to answer the call. Please retry.');
        updateCallStatus('failed');
      }
    }
  };

  // ---------------------------------------------------------
  // Handle Answer
  // ---------------------------------------------------------

  const handleAnswer = async (data) => {
    const pc = peerConnectionRef.current;
    try {
      console.log('[WebRTC] Answer received');

      if (
        !pc ||
        data?.callId !== callIdRef.current ||
        pc.signalingState !== 'have-local-offer'
      ) {
        console.warn('[WebRTC] Ignoring answer for an inactive negotiation');
        return;
      }

      await pc.setRemoteDescription(new RTCSessionDescription(data.answer));

      if (
        !isMountedRef.current ||
        peerConnectionRef.current !== pc ||
        data.callId !== callIdRef.current
      ) return;
      console.log('[WebRTC] Remote description set');
      await flushIceCandidates(pc, data.callId);
    } catch (err) {
      console.error('[WebRTC] Handle answer error:', err);
      if (
        isMountedRef.current &&
        peerConnectionRef.current === pc &&
        data?.callId === callIdRef.current
      ) {
        setNotice(err.message || 'Unable to complete call negotiation.');
        updateCallStatus('failed');
      }
    }
  };

  // ---------------------------------------------------------
  // Handle ICE Candidate
  // ---------------------------------------------------------

  const handleIceCandidate = async (data) => {
    try {
      if (!data?.candidate || !data.callId) return;

      const pc = peerConnectionRef.current;
      const remoteUfrags = [...(pc?.remoteDescription?.sdp || '').matchAll(/^a=ice-ufrag:(.+)$/gm)]
        .map((match) => match[1].trim());
      const candidateUfrag = data.candidate.usernameFragment ||
        data.candidate.candidate?.match(/(?:^|\s)ufrag\s+(\S+)/)?.[1];
      const staleRemoteDescription = candidateUfrag &&
        remoteUfrags.length &&
        !remoteUfrags.includes(candidateUfrag);

      if (
        !pc ||
        !pc.remoteDescription ||
        data.callId !== callIdRef.current ||
        staleRemoteDescription
      ) {
        if (
          !iceCandidateQueuesRef.current.has(data.callId) &&
          iceCandidateQueuesRef.current.size >= 4
        ) {
          iceCandidateQueuesRef.current.delete(iceCandidateQueuesRef.current.keys().next().value);
        }
        const queued = iceCandidateQueuesRef.current.get(data.callId) || [];
        if (queued.length < 100) {
          queued.push(data.candidate);
          iceCandidateQueuesRef.current.set(data.callId, queued);
        }
        return;
      }

      await pc.addIceCandidate(new RTCIceCandidate(data.candidate));

      console.log('[WebRTC] ICE candidate added');
    } catch (err) {
      console.error(
        '[WebRTC] ICE candidate error:',
        err
      );
    }
  };

  const endCall = (notifyPartner = true) => {
    if (notifyPartner && callIdRef.current) {
      socket?.emit('call:end', { roomCode, callId: callIdRef.current });
    }

    clearRecoveryTimers();
    restartInProgressRef.current = false;
    callGenerationRef.current += 1;
    mediaRequestIdRef.current += 1;
    pendingMediaStreamsRef.current.forEach((stream) => {
      stream.getTracks().forEach((track) => track.stop());
    });
    pendingMediaStreamsRef.current.clear();

    localStreamRef.current?.getTracks().forEach((track) => track.stop());
    localStreamRef.current = null;
    remoteStreamRef.current?.getTracks().forEach((track) => track.stop());
    remoteStreamRef.current = null;
    mediaPromiseRef.current = null;
    iceConfigPromiseRef.current = null;
    iceCandidateQueuesRef.current.clear();

    if (localVideoRef.current) localVideoRef.current.srcObject = null;
    if (remoteVideoRef.current) remoteVideoRef.current.srcObject = null;
    if (peerConnectionRef.current) {
      peerConnectionRef.current.close();
      peerConnectionRef.current = null;
    }

    callIdRef.current = null;
    setCameraOn(false);
    setMicOn(false);
    setCallActive(false);
    updateCallStatus('ended');
  };

  const retryCall = async () => {
    setError(null);
    setNotice(null);

    if (!partnerConnected) {
      updateCallStatus('ringing');
      await startCamera();
      return;
    }

    const pc = peerConnectionRef.current;
    if (pc && callIdRef.current && pc.connectionState !== 'closed') {
      restartAttemptsRef.current = 0;
      restartInProgressRef.current = false;
      await attemptIceRestart(pc, true);
      return;
    }

    if (isInitiatorRef.current) {
      await startNewCall();
    } else {
      socket?.emit('call:retry-request', { roomCode });
      updateCallStatus('ringing');
    }
  };

  // ---------------------------------------------------------
  // Handle Local Video Stream Attachment
  // ---------------------------------------------------------

  useEffect(() => {
    callStatusRef.current = callStatus;
  }, [callStatus]);

  useEffect(() => {
    if (callActive && localVideoRef.current && localStreamRef.current) {
      localVideoRef.current.srcObject = localStreamRef.current;
      localVideoRef.current.play().catch((e) => console.warn('[VideoCall] Auto-play error:', e));
    }
  }, [callActive]);

  // ---------------------------------------------------------
  // Socket + WebRTC Events
  // ---------------------------------------------------------

  useEffect(() => {
    if (!socket || !roomCode) return;

    const handleCallEnd = (data) => {
      if (data?.callId && data.callId !== callIdRef.current) return;
      endCall(false);
    };

    const handleRestartRequest = (data) => {
      if (
        isInitiatorRef.current &&
        data?.callId === callIdRef.current &&
        peerConnectionRef.current
      ) {
        if (callStatusRef.current === 'failed') {
          startNewCall();
        } else {
          attemptIceRestart(peerConnectionRef.current);
        }
      }
    };

    const handleRetryRequest = () => {
      if (!isInitiatorRef.current) return;

      const pc = peerConnectionRef.current;
      if (
        pc?.localDescription?.type === 'offer' &&
        pc.signalingState === 'have-local-offer' &&
        callIdRef.current
      ) {
        socket.emit('call:offer', {
          roomCode,
          callId: callIdRef.current,
          offer: pc.localDescription,
        });
      } else if (
        !callIdRef.current ||
        callStatusRef.current === 'failed' ||
        callStatusRef.current === 'ended'
      ) {
        startNewCall();
      }
    };

    const handleSocketDisconnect = () => {
      if (callStatusRef.current !== 'idle' && callStatusRef.current !== 'ended') {
        updateCallStatus('reconnecting');
        clearTimeout(signalingTimerRef.current);
        signalingTimerRef.current = setTimeout(() => {
          signalingTimerRef.current = null;
          if (!socket.connected) {
            updateCallStatus('failed');
            setNotice('Signaling was interrupted. Reconnect and retry the call.');
          }
        }, 15000);
      }
    };

    const handleSocketConnect = () => {
      clearTimeout(signalingTimerRef.current);
      signalingTimerRef.current = null;
    };

    socket.on(
      'call:offer',
      handleOffer
    );

    socket.on(
      'call:answer',
      handleAnswer
    );

    socket.on(
      'call:ice-candidate',
      handleIceCandidate
    );
    socket.on('call:restart-request', handleRestartRequest);
    socket.on('call:retry-request', handleRetryRequest);
    socket.on('call:end', handleCallEnd);
    socket.on('disconnect', handleSocketDisconnect);
    socket.on('connect', handleSocketConnect);

    return () => {
      socket.off(
        'call:offer',
        handleOffer
      );

      socket.off(
        'call:answer',
        handleAnswer
      );

      socket.off(
        'call:ice-candidate',
        handleIceCandidate
      );
      socket.off('call:restart-request', handleRestartRequest);
      socket.off('call:retry-request', handleRetryRequest);
      socket.off('call:end', handleCallEnd);
      socket.off('disconnect', handleSocketDisconnect);
      socket.off('connect', handleSocketConnect);
    };
  }, [socket, roomCode]);

  useEffect(() => {
    const previouslyConnected = previousPartnerConnectedRef.current;
    previousPartnerConnectedRef.current = partnerConnected;

    if (!partnerConnected) {
      isInitiatorRef.current = false;
      if (previouslyConnected) endCall(false);
      return;
    }

    if (callInitiator) {
      isInitiatorRef.current = true;
      if (!callIdRef.current) {
        startOutgoingCall();
      }
    }
  }, [partnerConnected, callInitiator]);

  // ---------------------------------------------------------
  // Stop Camera / Call
  // ---------------------------------------------------------

  const stopCamera = () => endCall(true);

  // ---------------------------------------------------------
  // Toggle Camera
  // ---------------------------------------------------------

  const toggleCamera = async () => {
    if (!localStreamRef.current) {
      await startCamera();
      return;
    }

    const videoTrack =
      localStreamRef.current.getVideoTracks()[0];

    if (!videoTrack) {
      await enableCamera();
      return;
    }

    videoTrack.enabled = !videoTrack.enabled;

    setCameraOn(videoTrack.enabled);
  };

  // ---------------------------------------------------------
  // Toggle Microphone
  // ---------------------------------------------------------

  const toggleMic = async () => {
    if (!localStreamRef.current) return;

    const audioTrack =
      localStreamRef.current.getAudioTracks()[0];

    if (!audioTrack) {
      await enableMicrophone();
      return;
    }

    audioTrack.enabled = !audioTrack.enabled;

    setMicOn(audioTrack.enabled);
  };

  // ---------------------------------------------------------
  // Cleanup
  // ---------------------------------------------------------

  useEffect(() => {
    isMountedRef.current = true;

    return () => {
      isMountedRef.current = false;
      clearRecoveryTimers();
      callGenerationRef.current += 1;
      mediaRequestIdRef.current += 1;
      pendingMediaStreamsRef.current.forEach((stream) => {
        stream.getTracks().forEach((track) => track.stop());
      });
      pendingMediaStreamsRef.current.clear();

      if (localStreamRef.current) {
        localStreamRef.current
          .getTracks()
          .forEach((track) => track.stop());
        localStreamRef.current = null;
      }

      if (peerConnectionRef.current) {
        peerConnectionRef.current.close();
        peerConnectionRef.current = null;
      }

      remoteStreamRef.current?.getTracks().forEach((track) => track.stop());
      remoteStreamRef.current = null;
      mediaPromiseRef.current = null;
      iceConfigPromiseRef.current = null;
      iceCandidateQueuesRef.current.clear();
      callIdRef.current = null;
      restartAttemptsRef.current = 0;
      restartInProgressRef.current = false;
      callStatusRef.current = 'idle';
    };
  }, []);

  // ---------------------------------------------------------
  // UI
  // ---------------------------------------------------------

  const callStatusLabels = {
    idle: 'Call not started',
    connecting: 'Connecting...',
    ringing: 'Ringing...',
    connected: 'Connected',
    reconnecting: 'Reconnecting...',
    failed: 'Connection failed',
    ended: 'Call ended',
  };

  return (
    <div className="absolute inset-0 bg-black overflow-hidden">

      {/* REMOTE VIDEO */}

      <video
        ref={remoteVideoRef}
        autoPlay
        playsInline
        className="w-full h-full object-cover bg-black"
      />

      {/* WAITING */}

      {!callActive && (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-dark-300">

          <Video className="w-10 h-10 text-primary-500/60 mb-3" />

          <p className="text-sm text-gray-300">
            {callStatusLabels[callStatus]}
          </p>

          <p className="text-xs text-gray-500 mt-1">
            {callStatus === 'idle'
              ? 'Start your camera to begin'
              : callStatus === 'ringing'
                ? 'Waiting for your partner...'
                : callStatus === 'failed'
                  ? 'Check your connection, then retry the call.'
                  : callStatus === 'ended'
                    ? 'The call has ended.'
                    : callStatusLabels[callStatus]}
          </p>

          {turnConfigured === false && (
            <p className="mt-2 px-5 text-center text-xs text-amber-200">
              No TURN relay is configured; restrictive networks may block this call.
            </p>
          )}

          {error && (
            <div className="mt-3 px-6 text-center">
              <p className="text-xs text-red-400 whitespace-pre-line">
                {error}
              </p>
            </div>
          )}

          <button
            onClick={callStatus === 'failed' || callStatus === 'ended' ? retryCall : startCamera}
            className="mt-5 px-5 py-2.5 rounded-full bg-primary-500 hover:bg-primary-400 text-white text-sm font-medium transition"
          >
            {callStatus === 'failed' || callStatus === 'ended'
              ? 'Retry Call'
              : error
                ? 'Retry Camera'
                : 'Start Camera'}
          </button>

          {callStatus !== 'idle' && callStatus !== 'ended' && (
            <button
              onClick={stopCamera}
              className="mt-2 px-5 py-2 rounded-full bg-red-500/80 hover:bg-red-600 text-white text-sm font-medium transition"
            >
              End Call
            </button>
          )}

          <button
            onClick={switchCamera}
            disabled={switchingCamera}
            className="w-10 h-10 rounded-full bg-white/15 hover:bg-white/25 disabled:opacity-50 flex items-center justify-center transition"
            title="Switch camera"
            aria-label="Switch camera"
          >
            <SwitchCamera className="w-5 h-5 text-white" />
          </button>

        </div>
      )}

      {/* LOCAL VIDEO */}

      {callActive && (
        <div className={`absolute top-3 left-3 rounded-full px-3 py-1 text-xs ${
          callStatus === 'connected'
            ? 'bg-green-600/80 text-white'
            : callStatus === 'failed'
              ? 'bg-red-600/80 text-white'
              : 'bg-black/70 text-white'
        }`}>
          {callStatusLabels[callStatus]}
        </div>
      )}

      {callActive && (
        <div className="absolute top-3 right-3 w-24 h-32 sm:w-28 sm:h-36 rounded-xl overflow-hidden border border-white/20 bg-black shadow-xl">

          {cameraOn ? (
            <video
              ref={localVideoRef}
              autoPlay
              muted
              playsInline
              className="w-full h-full object-cover"
            />
          ) : (
            <div className="absolute inset-0 flex items-center justify-center bg-dark-400">
              <span className="text-xs text-gray-300">Camera off</span>
            </div>
          )}

        </div>
      )}

      {callActive && notice && (
        <div className="absolute bottom-16 left-3 right-3 rounded-lg bg-black/80 px-3 py-2 text-center text-xs text-amber-200">
          {notice}
        </div>
      )}

      {/* CONTROLS */}

      {callActive && (
        <div className="absolute bottom-3 left-1/2 -translate-x-1/2 flex items-center gap-3">

          {/* MICROPHONE */}

          <button
            onClick={toggleMic}
            aria-label={micOn ? 'Mute microphone' : 'Enable microphone'}
            className={`w-10 h-10 rounded-full flex items-center justify-center transition ${
              micOn
                ? 'bg-white/15 hover:bg-white/25'
                : 'bg-red-500 hover:bg-red-600'
            }`}
            title={
              micOn
                ? 'Mute microphone'
                : 'Unmute microphone'
            }
          >
            {micOn ? (
              <Mic className="w-5 h-5 text-white" />
            ) : (
              <MicOff className="w-5 h-5 text-white" />
            )}
          </button>

          {/* CAMERA */}

          <button
            onClick={toggleCamera}
            aria-label={cameraOn ? 'Turn camera off' : 'Enable camera'}
            className={`w-10 h-10 rounded-full flex items-center justify-center transition ${
              cameraOn
                ? 'bg-white/15 hover:bg-white/25'
                : 'bg-red-500 hover:bg-red-600'
            }`}
            title={
              cameraOn
                ? 'Turn camera off'
                : 'Turn camera on'
            }
          >
            {cameraOn ? (
              <Video className="w-5 h-5 text-white" />
            ) : (
              <VideoOff className="w-5 h-5 text-white" />
            )}
          </button>

          {(callStatus === 'failed' || callStatus === 'ended') && (
            <button
              onClick={retryCall}
              className="h-10 rounded-full bg-primary-500 hover:bg-primary-400 px-4 text-xs font-medium text-white transition"
            >
              Retry
            </button>
          )}

          {/* END CALL */}

          <button
            onClick={stopCamera}
            aria-label="End call"
            className="w-10 h-10 rounded-full bg-red-500 hover:bg-red-600 flex items-center justify-center transition"
            title="End call"
          >
            <PhoneOff className="w-5 h-5 text-white" />
          </button>

        </div>
      )}

    </div>
  );
};

export default VideoCall;