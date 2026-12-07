import { useEffect, useRef, useState } from 'react';
import {
  Video,
  VideoOff,
  Mic,
  MicOff,
  PhoneOff,
  SwitchCamera,
} from 'lucide-react';

const VideoCall = ({ socket, roomCode }) => {
  const localVideoRef = useRef(null);
  const remoteVideoRef = useRef(null);

  const peerConnectionRef = useRef(null);
  const localStreamRef = useRef(null);
  const pendingMediaStreamsRef = useRef(new Set());
  const mediaPromiseRef = useRef(null);
  const mediaRequestIdRef = useRef(0);
  const isMountedRef = useRef(false);
  const iceCandidateQueue = useRef([]);

  const [cameraOn, setCameraOn] = useState(false);
  const [micOn, setMicOn] = useState(false);
  const [callActive, setCallActive] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [availableCameras, setAvailableCameras] = useState([]);
  const [facingMode, setFacingMode] = useState('user');
  const [switchingCamera, setSwitchingCamera] = useState(false);

  // ---------------------------------------------------------
  // WebRTC configuration
  // ---------------------------------------------------------

  const rtcConfig = {
    iceServers: [
      {
        urls: 'stun:stun.l.google.com:19302',
      },
      {
        urls: 'stun:stun1.l.google.com:19302',
      },
    ],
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

    const pc = new RTCPeerConnection(rtcConfig);

    peerConnectionRef.current = pc;

    // Receive partner's video/audio
    pc.ontrack = (event) => {
      console.log('[WebRTC] Remote track received');

      if (remoteVideoRef.current && event.streams[0]) {
        remoteVideoRef.current.srcObject = event.streams[0];

        remoteVideoRef.current
          .play()
          .catch((err) => {
            console.warn('[WebRTC] Remote video autoplay:', err);
          });
      }
    };

    // Send ICE candidates through Socket.io
    pc.onicecandidate = (event) => {
      if (!event.candidate) return;

      console.log('[WebRTC] Sending ICE candidate');

      socket?.emit('call:ice-candidate', {
        roomCode,
        candidate: event.candidate,
      });
    };

    pc.onconnectionstatechange = () => {
      console.log(
        '[WebRTC] Connection state:',
        pc.connectionState
      );

      if (
        pc.connectionState === 'failed' ||
        pc.connectionState === 'disconnected' ||
        pc.connectionState === 'closed'
      ) {
        console.warn('[WebRTC] Connection lost');
        if (isMountedRef.current && pc.connectionState !== 'closed') {
          setNotice('The call connection was lost. End the call and retry; some networks require a TURN relay.');
        }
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

  // ---------------------------------------------------------
  // Create Offer
  // ---------------------------------------------------------

  const createOffer = async (pc = createPeerConnection()) => {
    try {
      console.log('[WebRTC] Creating offer');

      if (pc.signalingState !== 'stable') return;

      await addLocalTracks(pc);

      const offer = await pc.createOffer();

      await pc.setLocalDescription(offer);

      socket?.emit('call:offer', {
        roomCode,
        offer,
      });

      console.log('[WebRTC] Offer sent');
    } catch (err) {
      console.error('[WebRTC] Offer error:', err);
      if (isMountedRef.current) {
        setNotice(err.message || 'Unable to start the call. Check browser support and try again.');
      }
    }
  };

  // ---------------------------------------------------------
  // Handle Offer
  // ---------------------------------------------------------

  const handleOffer = async (data) => {
    try {
      console.log('[WebRTC] Offer received');

      const stream = await startCamera();

      if (!stream) return;

      const pc = createPeerConnection();

      await addLocalTracks(pc);

      await pc.setRemoteDescription(
        new RTCSessionDescription(data.offer)
      );

      // Process any ICE candidates that arrived before the remote description was set
      while (iceCandidateQueue.current.length > 0) {
        const candidate = iceCandidateQueue.current.shift();
        try {
          await pc.addIceCandidate(new RTCIceCandidate(candidate));
          console.log('[WebRTC] Queued ICE candidate added');
        } catch (e) {
          console.warn('[WebRTC] Error adding queued ICE candidate', e);
        }
      }

      const answer = await pc.createAnswer();

      await pc.setLocalDescription(answer);

      socket?.emit('call:answer', {
        roomCode,
        answer,
      });

      console.log('[WebRTC] Answer sent');
    } catch (err) {
      console.error('[WebRTC] Handle offer error:', err);
      if (isMountedRef.current) {
        setNotice(err.message || 'Unable to answer the call. Please retry.');
      }
    }
  };

  // ---------------------------------------------------------
  // Handle Answer
  // ---------------------------------------------------------

  const handleAnswer = async (data) => {
    try {
      console.log('[WebRTC] Answer received');

      const pc = peerConnectionRef.current;

      if (!pc) {
        console.warn(
          '[WebRTC] No peer connection for answer'
        );
        return;
      }

      await pc.setRemoteDescription(
        new RTCSessionDescription(data.answer)
      );

      console.log('[WebRTC] Remote description set');

      // Process any ICE candidates that arrived before the remote description was set
      while (iceCandidateQueue.current.length > 0) {
        const candidate = iceCandidateQueue.current.shift();
        try {
          await pc.addIceCandidate(new RTCIceCandidate(candidate));
          console.log('[WebRTC] Queued ICE candidate added');
        } catch (e) {
          console.warn('[WebRTC] Error adding queued ICE candidate', e);
        }
      }
    } catch (err) {
      console.error('[WebRTC] Handle answer error:', err);
    }
  };

  // ---------------------------------------------------------
  // Handle ICE Candidate
  // ---------------------------------------------------------

  const handleIceCandidate = async (data) => {
    try {
      if (!data.candidate) return;

      const pc = peerConnectionRef.current;

      if (!pc || !pc.remoteDescription) {
        console.log('[WebRTC] Queuing ICE candidate (pc not ready)');
        iceCandidateQueue.current.push(data.candidate);
        return;
      }

      await pc.addIceCandidate(
        new RTCIceCandidate(data.candidate)
      );

      console.log('[WebRTC] ICE candidate added');
    } catch (err) {
      console.error(
        '[WebRTC] ICE candidate error:',
        err
      );
    }
  };

  // ---------------------------------------------------------
  // Handle Local Video Stream Attachment
  // ---------------------------------------------------------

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

    console.log(
      '[VideoCall] Setting up WebRTC listeners'
    );

    // Existing person receives this when partner joins
    const handlePartnerJoined = async () => {
      console.log(
        '[VideoCall] Partner joined - creating offer'
      );

      const stream = await startCamera();

      if (!stream) return;

      await createOffer();
    };

    socket.on(
      'room:partner_joined',
      handlePartnerJoined
    );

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

    return () => {
      socket.off(
        'room:partner_joined',
        handlePartnerJoined
      );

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
    };
  }, [socket, roomCode]);

  // ---------------------------------------------------------
  // Stop Camera / Call
  // ---------------------------------------------------------

  const stopCamera = () => {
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

    mediaPromiseRef.current = null;

    if (localVideoRef.current) {
      localVideoRef.current.srcObject = null;
    }

    if (remoteVideoRef.current) {
      remoteVideoRef.current.srcObject = null;
    }

    if (peerConnectionRef.current) {
      peerConnectionRef.current.close();
      peerConnectionRef.current = null;
    }

    setCameraOn(false);
    setCallActive(false);

    console.log('[VideoCall] Call stopped');
  };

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

      mediaPromiseRef.current = null;
    };
  }, []);

  // ---------------------------------------------------------
  // UI
  // ---------------------------------------------------------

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
            Video Call
          </p>

          <p className="text-xs text-gray-500 mt-1">
            Start your camera to begin
          </p>

          {error && (
            <div className="mt-3 px-6 text-center">
              <p className="text-xs text-red-400 whitespace-pre-line">
                {error}
              </p>
            </div>
          )}

          <button
            onClick={startCamera}
            className="mt-5 px-5 py-2.5 rounded-full bg-primary-500 hover:bg-primary-400 text-white text-sm font-medium transition"
          >
            {error ? 'Retry Camera' : 'Start Camera'}
          </button>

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