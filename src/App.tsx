import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { supabase } from "./lib/supabase";
import "./App.css";

type Participant = { id: string; nickname: string; is_online: boolean };
type RoomState = { room_id: number; room_name: string; participants: Participant[] };
type Song = { id: string; video_id: string; title: string; position: number; created_at?: string };
type YouTubeSearchResult = { videoId: string; title: string; channelTitle: string; thumbnail: string };
type SyncState = { room_id: number; current_video_id: string | null; playing: boolean; playback_position: number; version: number; updated_at: string };
type MusicState = { playlist: Song[]; sync_state: SyncState | null; server_now: string };
type MobileTab = "search" | "queue" | "room";

const INACTIVITY_LIMIT_MS = 20 * 60 * 1000;
type PlayerState = { PLAYING: number; PAUSED: number; BUFFERING: number; CUED: number; ENDED: number; UNSTARTED: number };
type YTPlayer = { playVideo: () => void; pauseVideo: () => void; seekTo: (seconds: number, allowSeekAhead: boolean) => void; getCurrentTime: () => number; getDuration: () => number; getPlayerState: () => number; setVolume: (volume: number) => void; mute: () => void; unMute: () => void; destroy: () => void; loadVideoById: (videoId: string, startSeconds?: number) => void; cueVideoById: (videoId: string, startSeconds?: number) => void };
declare global { interface Window { YT?: { Player: new (element: HTMLElement, options: Record<string, unknown>) => YTPlayer; PlayerState: PlayerState }; onYouTubeIframeAPIReady?: () => void; } }

function errorText(error: unknown): string {
  if (typeof error === "object" && error !== null && "message" in error) return String((error as { message: unknown }).message);
  return typeof error === "string" ? error : "An unexpected error occurred.";
}
function videoIdFromUrl(value: string): string {
  try {
    const url = new URL(value.trim());
    const host = url.hostname.replace(/^www\./, "").toLowerCase();
    let id = "";
    if (host === "youtu.be") id = url.pathname.split("/").filter(Boolean)[0] || "";
    if (host === "youtube.com" || host === "m.youtube.com" || host === "music.youtube.com") {
      id = url.searchParams.get("v") || "";
      const parts = url.pathname.split("/").filter(Boolean);
      if (!id && ["embed", "shorts", "live"].includes(parts[0])) id = parts[1] || "";
    }
    return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : "";
  } catch { return ""; }
}
function formatTime(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds); return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export default function App() {
  const [nickname, setNickname] = useState("");
  const [pin, setPin] = useState("");
  const [room, setRoom] = useState<RoomState | null>(null);
  const [music, setMusic] = useState<MusicState>({ playlist: [], sync_state: null, server_now: new Date().toISOString() });
  const [loading, setLoading] = useState(true);
  const [joining, setJoining] = useState(false);
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<YouTubeSearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [showManualUrl, setShowManualUrl] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [volume, setVolume] = useState(75);
  const [duration, setDuration] = useState(0);
  const [position, setPosition] = useState(0);
  const [playerReady, setPlayerReady] = useState(false);
  const [expandedQueue, setExpandedQueue] = useState(true);
  const [mobileTab, setMobileTab] = useState<MobileTab>("search");
  const [networkOnline, setNetworkOnline] = useState(navigator.onLine);
  const [realtimeConnected, setRealtimeConnected] = useState(false);
  const playerRef = useRef<YTPlayer | null>(null);
  const playerReadyRef = useRef(false);
  const pendingVideoRef = useRef<string | null>(null);
  const playerHostRef = useRef<HTMLDivElement | null>(null);
  const currentVideoRef = useRef<string | null>(null);
  const versionRef = useRef(-1);
  const suppressEventsRef = useRef(false);
  const lastSyncAtRef = useRef(0);
  const musicRef = useRef(music);
  const accessTokenRef = useRef<string | null>(null);
  const inactivityExitStartedRef = useRef(false);
  musicRef.current = music;
  const current = useMemo(() => music.playlist.find(song => song.video_id === music.sync_state?.current_video_id) || null, [music]);
  const isPlaying = !!music.sync_state?.playing;

  const getRoomState = useCallback(async () => {
    const { data, error: rpcError } = await supabase.rpc("get_room_state");
    if (rpcError) throw rpcError;
    setRoom(data as RoomState);
  }, []);
  const getMusicState = useCallback(async () => {
    const { data, error: rpcError } = await supabase.rpc("get_music_state");
    if (rpcError) throw rpcError;
    const next = data as MusicState;
    if (next?.sync_state && Number(next.sync_state.version) < versionRef.current) return musicRef.current;
    if (next?.sync_state) versionRef.current = Number(next.sync_state.version);
    const normalized: MusicState = { playlist: Array.isArray(next?.playlist) ? next.playlist : [], sync_state: next?.sync_state || null, server_now: next?.server_now || new Date().toISOString() };
    musicRef.current = normalized;
    setMusic(normalized);
    return normalized;
  }, []);

  // Keep the current access token available for a best-effort leave request on page close.
  useEffect(() => {
    const { data: authListener } = supabase.auth.onAuthStateChange((_event, session) => {
      accessTokenRef.current = session?.access_token ?? null;
    });
    void supabase.auth.getSession().then(({ data }) => {
      accessTokenRef.current = data.session?.access_token ?? null;
    });
    return () => authListener.subscription.unsubscribe();
  }, []);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const { data, error: sessionError } = await supabase.auth.getSession();
        if (sessionError) throw sessionError;
        if (!data.session) { const { error: authError } = await supabase.auth.signInAnonymously(); if (authError) throw authError; }
        try { await getRoomState(); } catch { if (alive) setRoom(null); }
      } catch (err) { if (alive) setError(errorText(err)); }
      finally { if (alive) setLoading(false); }
    })();
    return () => { alive = false; };
  }, [getRoomState]);

  useEffect(() => {
    if (!room) return;
    let stopped = false;
    const heartbeat = async () => { const { error: e } = await supabase.rpc("participant_heartbeat"); if (e && !stopped) setError(errorText(e)); };
    const refresh = async () => { try { await getRoomState(); await getMusicState(); } catch (e) { if (!stopped) setError(errorText(e)); } };
    void heartbeat(); void refresh();
    const beat = window.setInterval(heartbeat, 20_000);
    const poll = window.setInterval(refresh, 15_000);
    const channel = supabase.channel("sync-music-room-state")
      .on("postgres_changes", { event: "*", schema: "public", table: "playlist" }, () => { void getMusicState(); })
      .on("postgres_changes", { event: "*", schema: "public", table: "sync_state" }, () => { void getMusicState(); })
      .subscribe((status) => { setRealtimeConnected(status === "SUBSCRIBED"); });
    return () => { stopped = true; window.clearInterval(beat); window.clearInterval(poll); void supabase.removeChannel(channel); };
  }, [room?.room_id, getRoomState, getMusicState]);

  // Recover room state when the browser regains network connectivity.
  useEffect(() => {
    const onOnline = () => { setNetworkOnline(true); void getRoomState(); void getMusicState(); };
    const onOffline = () => { setNetworkOnline(false); setRealtimeConnected(false); };
    const onFocus = () => { if (navigator.onLine) { void getRoomState(); void getMusicState(); } };
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    window.addEventListener("focus", onFocus);
    return () => { window.removeEventListener("online", onOnline); window.removeEventListener("offline", onOffline); window.removeEventListener("focus", onFocus); };
  }, [getRoomState, getMusicState]);

  // Leave after 20 minutes without user interaction. Playback itself does not reset this timer.
  useEffect(() => {
    if (!room) return;

    let stopped = false;
    let lastActivityAt = Date.now();
    inactivityExitStartedRef.current = false;

    const recordActivity = () => {
      if (!stopped && !inactivityExitStartedRef.current) {
        lastActivityAt = Date.now();
      }
    };

    const checkInactivity = () => {
      if (
        !stopped &&
        !inactivityExitStartedRef.current &&
        Date.now() - lastActivityAt >= INACTIVITY_LIMIT_MS
      ) {
        inactivityExitStartedRef.current = true;
        void leaveRoom(
          "You were automatically removed after 20 minutes of inactivity. Enter the PIN to rejoin."
        );
      }
    };

    const activityEvents = ["pointerdown", "pointermove", "keydown", "touchstart", "wheel", "scroll"] as const;
    activityEvents.forEach((eventName) => {
      window.addEventListener(eventName, recordActivity, { passive: true });
    });

    const checker = window.setInterval(checkInactivity, 15_000);

    return () => {
      stopped = true;
      window.clearInterval(checker);
      activityEvents.forEach((eventName) => {
        window.removeEventListener(eventName, recordActivity);
      });
    };
  }, [room?.room_id]);

  // Try to mark the participant inactive when this tab is closed or navigated away from.
  // The server-side 90-second heartbeat timeout remains the fallback if this request is dropped.
  useEffect(() => {
    if (!room) return;

    const handlePageHide = () => {
      const accessToken = accessTokenRef.current;
      const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
      const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;
      if (!accessToken || !supabaseUrl || !supabaseAnonKey) return;

      void fetch(`${supabaseUrl.replace(/\/$/, "")}/rest/v1/rpc/leave_room`, {
        method: "POST",
        headers: {
          apikey: supabaseAnonKey,
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: "{}",
        keepalive: true,
      }).catch(() => {
        // Browser shutdown can interrupt network requests; heartbeat expiry handles this case.
      });
    };

    window.addEventListener("pagehide", handlePageHide);
    return () => window.removeEventListener("pagehide", handlePageHide);
  }, [room?.room_id]);

  // Load the official YouTube IFrame Player API once and create one local player per listener.
  useEffect(() => {
    if (!room || !current || !playerHostRef.current) return;
    let cancelled = false;
    const createPlayer = () => {
      if (cancelled || !window.YT?.Player || !playerHostRef.current || playerRef.current) return;
      playerRef.current = new window.YT.Player(playerHostRef.current, {
        width: "100%", height: "100%", videoId: current.video_id,
        playerVars: { playsinline: 1, rel: 0, origin: window.location.origin },
        events: {
          onReady: (event: { target: YTPlayer }) => {
            playerRef.current = event.target; playerReadyRef.current = true; setPlayerReady(true); event.target.setVolume(volume);
            const pendingVideo = pendingVideoRef.current;
            if (pendingVideo) { pendingVideoRef.current = null; event.target.loadVideoById(pendingVideo); }
            const state = musicRef.current.sync_state;
            if (state) { const elapsed = state.playing ? Math.max(0, (Date.now() - new Date(state.updated_at).getTime()) / 1000) : 0; event.target.seekTo(Math.max(0, state.playback_position + elapsed), true); if (state.playing) event.target.playVideo(); }
          },
          onStateChange: (event: { data: number }) => {
            const yt = window.YT?.PlayerState;
            if (!yt || suppressEventsRef.current) return;
            if (event.data === yt.PLAYING || event.data === yt.PAUSED || event.data === yt.CUED) { playerReadyRef.current = true; setPlayerReady(true); }
            if (event.data === yt.ENDED) void advanceTrack(1);
          },
          onError: (event: { data?: number }) => { playerReadyRef.current = false; setPlayerReady(false); setError(`YouTube could not play this video (player error ${event.data ?? "unknown"}). It may be unavailable, blocked for embedding, or restricted in your region.`); }
        }
      });
    };
    if (window.YT?.Player) createPlayer();
    else {
      const existing = document.querySelector<HTMLScriptElement>('script[src="https://www.youtube.com/iframe_api"]');
      if (!existing) { const script = document.createElement("script"); script.src = "https://www.youtube.com/iframe_api"; script.async = true; document.head.appendChild(script); }
      const previous = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => { previous?.(); createPlayer(); };
    }
    return () => { cancelled = true; };
  }, [room?.room_id, current?.video_id]);

  useEffect(() => {
    const id = current?.video_id || null;
    if (id === currentVideoRef.current) return;
    currentVideoRef.current = id;
    setPosition(0);
    setDuration(0);
    if (!id) {
      playerReadyRef.current = false;
      setPlayerReady(false);
      pendingVideoRef.current = null;
      return;
    }
    // The IFrame API may not be ready yet on the first selection. Defer loading
    // until onReady rather than calling loadVideoById on an unready player.
    if (playerRef.current && playerReadyRef.current) {
      setPlayerReady(false);
      suppressEventsRef.current = true;
      playerRef.current.loadVideoById(id, 0);
      window.setTimeout(() => { suppressEventsRef.current = false; }, 900);
    } else {
      pendingVideoRef.current = id;
    }
  }, [current?.video_id]);

  useEffect(() => {
    if (!playerRef.current || !current || !music.sync_state) return;
    const state = music.sync_state;
    if (Number(state.version) <= versionRef.current && Date.now() - lastSyncAtRef.current < 300) return;
    versionRef.current = Number(state.version);
    const target = Math.max(0, state.playback_position + (state.playing ? (Date.now() - new Date(state.updated_at).getTime()) / 1000 : 0));
    const actual = playerRef.current.getCurrentTime?.() || 0;
    suppressEventsRef.current = true;
    if (Math.abs(actual - target) > 0.5) playerRef.current.seekTo(target, true);
    if (state.playing) playerRef.current.playVideo(); else playerRef.current.pauseVideo();
    window.setTimeout(() => { suppressEventsRef.current = false; }, 500);
    lastSyncAtRef.current = Date.now();
  }, [music.sync_state?.version, current?.video_id]);

  useEffect(() => {
    if (!playerReady || !playerRef.current) return;
    const timer = window.setInterval(() => {
      const p = playerRef.current; if (!p) return;
      const now = p.getCurrentTime(); const length = p.getDuration();
      if (Number.isFinite(now)) setPosition(now);
      if (Number.isFinite(length)) setDuration(length);
      const shared = musicRef.current.sync_state;
      if (shared?.playing && Date.now() - lastSyncAtRef.current > 5000) {
        const expected = shared.playback_position + Math.max(0, (Date.now() - new Date(shared.updated_at).getTime()) / 1000);
        if (Math.abs(now - expected) > 1.25) { suppressEventsRef.current = true; p.seekTo(expected, true); window.setTimeout(() => { suppressEventsRef.current = false; }, 500); }
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [playerReady]);

  useEffect(() => { playerRef.current?.setVolume(volume); }, [volume]);

  async function handleJoin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError(""); setNotice("");
    const clean = nickname.trim();
    if (!clean || clean.length > 30) { setError("Enter a nickname between 1 and 30 characters."); return; }
    if (!/^[0-9]{4}$/.test(pin)) { setError("Enter your four-digit room PIN."); return; }
    setJoining(true);
    try {
      const { data, error: sessionError } = await supabase.auth.getSession(); if (sessionError) throw sessionError;
      if (!data.session) { const { error: authError } = await supabase.auth.signInAnonymously(); if (authError) throw authError; }
      const { error: joinError } = await supabase.rpc("join_room", { p_pin: pin, p_nickname: clean }); if (joinError) throw joinError;
      await getRoomState(); await getMusicState(); setNotice("You joined the listening room."); setPin("");
    } catch (e) { setError(errorText(e)); } finally { setJoining(false); }
  }
  async function leaveRoom(message = "You left the room.") {
    setBusy(true);
    try {
      const { error: e } = await supabase.rpc("leave_room");
      if (e) throw e;
      setRoom(null);
      setMusic({ playlist: [], sync_state: null, server_now: new Date().toISOString() });
      playerRef.current?.destroy();
      playerRef.current = null;
      playerReadyRef.current = false;
      pendingVideoRef.current = null;
      setPlayerReady(false);
      setNotice(message);
      setError("");
    } catch (e) {
      inactivityExitStartedRef.current = false;
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  async function addVideo(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const id = videoIdFromUrl(url);
    if (!id) { setError("Paste a valid YouTube video, Shorts or youtu.be URL."); return; }
    setBusy(true); setError("");
    try { const { error: e } = await supabase.rpc("add_playlist_video", { p_video_id: id, p_title: title.trim() || null }); if (e) throw e; setUrl(""); setTitle(""); await getMusicState(); setNotice("Added to the shared playlist."); }
    catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  async function searchYouTube(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const query = searchQuery.trim();
    setError("");
    setNotice("");
    if (query.length < 2) { setError("Enter at least 2 characters to search YouTube."); return; }
    setSearching(true);
    setSearchResults([]);
    try {
      const { data, error: searchError } = await supabase.functions.invoke("youtube-search", {
        body: { q: query },
      });
      if (searchError) throw searchError;
      const videos = (data as { videos?: YouTubeSearchResult[] } | null)?.videos;
      if (!Array.isArray(videos)) throw new Error("The search function returned an unexpected response.");
      setSearchResults(videos);
      if (videos.length === 0) setNotice("No videos found. Try another search.");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSearching(false);
    }
  }

  async function playSearchResult(video: YouTubeSearchResult) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      // Reuse an existing playlist entry when possible; otherwise add only
      // the one result the user selected.
      const latestMusic = await getMusicState();
      let selected = latestMusic.playlist.find(song => song.video_id === video.videoId);
      if (!selected) {
        const { error: addError } = await supabase.rpc("add_playlist_video", {
          p_video_id: video.videoId,
          p_title: video.title,
        });
        if (addError) throw addError;
        const refreshedMusic = await getMusicState();
        selected = refreshedMusic.playlist.find(song => song.video_id === video.videoId);
      }
      if (!selected) throw new Error("The selected song was not returned by the shared playlist. Refresh and try again.");

      const { error: selectError } = await supabase.rpc("select_playlist_video", {
        p_playlist_id: selected.id,
      });
      if (selectError) throw selectError;

      // Mark the shared track as playing. The browser may still require a
      // local tap on Play because autoplay restrictions differ by device.
      const { error: playError } = await supabase.rpc("set_playback_state", {
        p_action: "play",
        p_position: 0,
      });
      if (playError) throw playError;

      await getMusicState();
      setSearchResults([]);
      setSearchQuery("");
      setNotice(`Selected: ${video.title}`);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function selectSong(song: Song) {
    setBusy(true);
    setError("");
    try {
      const { error: selectError } = await supabase.rpc("select_playlist_video", { p_playlist_id: song.id });
      if (selectError) throw selectError;
      const { error: playError } = await supabase.rpc("set_playback_state", { p_action: "play", p_position: 0 });
      if (playError) throw playError;
      await getMusicState();
      setNotice(`Playing: ${song.title || "Selected track"}`);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  async function removeSong(song: Song) {
    setBusy(true); try { const { error: e } = await supabase.rpc("remove_playlist_video", { p_playlist_id: song.id }); if (e) throw e; await getMusicState(); }
    catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  async function moveSong(song: Song, direction: -1 | 1) {
    const list = musicRef.current.playlist;
    const from = list.findIndex(item => item.id === song.id);
    const to = from + direction;
    if (from < 0 || to < 0 || to >= list.length) return;
    setBusy(true); setError("");
    try {
      const { error: moveError } = await supabase.rpc("move_playlist_item", {
        p_playlist_id: song.id,
        p_new_position: to,
      });
      if (moveError) throw moveError;
      await getMusicState();
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }

  async function sendPlayback(action: "play" | "pause" | "seek", at?: number) {
    if (!current || !playerRef.current) return;
    const player = playerRef.current;
    const point = at ?? player.getCurrentTime();
    setBusy(true);
    try { const { error: e } = await supabase.rpc("set_playback_state", { p_action: action, p_position: Math.max(0, point) }); if (e) throw e; await getMusicState(); }
    catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  async function advanceTrack(direction: number) {
    const list = musicRef.current.playlist; const activeId = musicRef.current.sync_state?.current_video_id;
    const index = list.findIndex(song => song.video_id === activeId); const next = list[index + direction];
    if (next) await selectSong(next);
  }
  async function togglePlayback() {
    if (!current || !playerRef.current) return;
    const point = playerRef.current.getCurrentTime();
    await sendPlayback(isPlaying ? "pause" : "play", point);
  }
  async function seekTo(value: number) { playerRef.current?.seekTo(value, true); await sendPlayback("seek", value); }

  if (loading) return <main className="loading-screen"><div className="loading-orb" /><p>Preparing your listening room...</p></main>;

  return <main className="app-shell">
    <header className="topbar"><div className="brand"><div className="brand-icon">♫</div><div><h1>Sync Music Room</h1><span>Listen together, anywhere.</span></div></div><div className={`connection-status ${!networkOnline ? "connection-offline" : ""}`}><span className="status-dot" />{!networkOnline ? "Offline" : realtimeConnected ? "Synced" : "Reconnecting"}</div></header>
    {!room ? <section className="join-layout"><div className="welcome-panel"><span className="eyebrow">YOUR PRIVATE SPACE</span><h2>One room.<br />Two listeners.<br /><span>One soundtrack.</span></h2><p>Enter your nickname and shared PIN to join your private listening room.</p><div className="music-decoration"><div className="music-circle">♫</div><div className="music-lines">{[1,2,3,4,5,6,7].map(n => <span key={n} />)}</div></div></div>
      <form className="join-card" onSubmit={handleJoin}><div className="card-heading"><span className="eyebrow">WELCOME BACK</span><h2>Enter your room</h2><p>Your shared space is waiting.</p></div><label htmlFor="nickname">Your nickname</label><input id="nickname" value={nickname} onChange={e => setNickname(e.target.value)} maxLength={30} placeholder="Enter your name" autoComplete="nickname" /><label htmlFor="pin">Four-digit room PIN</label><input id="pin" type="password" inputMode="numeric" maxLength={4} value={pin} onChange={e => setPin(e.target.value.replace(/\D/g, "").slice(0,4))} placeholder="••••" autoComplete="off" />{error && <div className="alert error">{error}</div>}{notice && <div className="alert success">{notice}</div>}<button className="join-button" disabled={joining}>{joining ? "Joining room..." : "Join listening room"}<span>→</span></button><p className="privacy-note">Private room · Maximum two participants</p></form>
    </section> : <section className={`room-layout ${mobileTab === "room" ? "mobile-room-view" : ""}`}>
      <div className="room-heading"><div><span className="eyebrow">YOUR PRIVATE SPACE</span><h2>{room.room_name}</h2><p>Your shared listening room is active.</p></div><button className="leave-button" onClick={() => void leaveRoom()} disabled={busy}>Leave room</button></div>
      {error && <div className="alert error">{error}</div>}{notice && <div className="alert success">{notice}</div>}
      <div className={`room-card mobile-room-panel ${mobileTab === "room" ? "mobile-panel-active" : ""}`}><div className="room-card-heading"><div><h3>People in your room</h3><p>Only two participants can join.</p></div><span className="participant-count">{room.participants.length}/2</span></div><div className="participant-list">{room.participants.map(person => <div className="participant" key={person.id}><div className="avatar">{person.nickname.charAt(0).toUpperCase()}</div><div className="participant-info"><strong>{person.nickname}</strong><span>{person.is_online ? "Online" : "Connection inactive"}</span></div><span className={`participant-dot ${person.is_online ? "online" : "offline"}`} /></div>)}</div>{room.participants.length < 2 && <div className="waiting-message"><span className="waiting-pulse" />Waiting for the second listener...</div>}</div>
      <div className="music-workspace"><section className="player-card"><div className="player-topline"><div><span className="eyebrow">NOW PLAYING</span><h3>Shared listening</h3></div><span className="youtube-chip">YouTube player</span></div><div className="video-frame"><div ref={playerHostRef} className="youtube-host" />{current && !playerReady && <div className="player-loading"><span className="search-spinner" /><strong>{networkOnline ? "Preparing selected video..." : "Waiting for internet connection..."}</strong><small>If playback does not start, tap Play below. Your queue is saved.</small></div>}{!current && <div className="player-empty"><div className="player-symbol">♫</div><h3>Your next song starts here.</h3><p>Add a YouTube video to begin.</p></div>}</div><div className="track-details"><div className="track-art">♫</div><div className="track-name"><span className="eyebrow">CURRENT TRACK</span><strong>{current?.title || "Nothing playing yet"}</strong><small>{current ? "Shared YouTube video" : "Waiting for your first song"}</small></div></div>
        <div className="timeline"><span>{formatTime(position)}</span><input aria-label="Playback position" type="range" min="0" max={Math.max(duration,1)} step="0.25" value={Math.min(position,duration || position)} disabled={!current || !playerReady} onChange={e => setPosition(Number(e.target.value))} onMouseUp={e => void seekTo(Number((e.target as HTMLInputElement).value))} onTouchEnd={e => void seekTo(Number((e.target as HTMLInputElement).value))} /><span>{formatTime(duration)}</span></div>
        <div className="player-controls"><button aria-label="Previous track" disabled={!current || busy || music.playlist.findIndex(s => s.video_id === current.video_id) <= 0} onClick={() => void advanceTrack(-1)}>⏮</button><button className="play-button" aria-label={isPlaying ? "Pause" : "Play"} disabled={!current || !playerReady || busy} onClick={() => void togglePlayback()}>{isPlaying ? "Ⅱ" : "▶"}</button><button aria-label="Next track" disabled={!current || busy || music.playlist.findIndex(s => s.video_id === current.video_id) >= music.playlist.length - 1} onClick={() => void advanceTrack(1)}>⏭</button></div>
        {current && !isPlaying && <p className="playback-help">If the video stays paused, press Play once on this device. Browsers may block remote autoplay.</p>}
        <div className="volume-row"><span>Volume</span><input aria-label="Local volume" type="range" min="0" max="100" value={volume} onChange={e => setVolume(Number(e.target.value))} /><strong>{volume}%</strong><small>Only affects your device</small></div>
      </section>
      <aside className={`playlist-card ${mobileTab === "search" ? "mobile-search-active" : ""} ${mobileTab === "queue" ? "mobile-queue-active" : ""}`}><div className="playlist-heading"><div><span className="eyebrow">YOUR MUSIC</span><h3>Shared playlist</h3></div><span className="song-count">{music.playlist.length} tracks</span></div><div className="youtube-search-panel mobile-search-panel">
        <form className="youtube-search-form" onSubmit={searchYouTube}>
          <label htmlFor="youtube-search">Find music on YouTube</label>
          <div className="youtube-search-row">
            <input id="youtube-search" value={searchQuery} onChange={e => setSearchQuery(e.target.value)} maxLength={100} placeholder="Search songs, artists or albums..." />
            <button className="search-button" type="submit" disabled={searching || searchQuery.trim().length < 2}>{searching ? "Searching..." : "Search"}</button>
          </div>
          <p className="search-hint">Choose one result to play it and add only that song to the shared queue.</p>
        </form>
        {searching && <div className="search-state"><span className="search-spinner" />Searching YouTube...</div>}
        {!searching && searchResults.length > 0 && <div className="search-results" aria-live="polite">
          <div className="search-results-heading"><strong>Search results</strong><span>{searchResults.length} videos · select one to play</span></div>
          {searchResults.map(video => <div className="search-result" key={video.videoId}>
            {video.thumbnail ? <img className="search-thumbnail" src={video.thumbnail} alt="" loading="lazy" /> : <div className="search-thumbnail thumbnail-fallback">♫</div>}
            <div className="search-result-info"><strong title={video.title}>{video.title}</strong><small>{video.channelTitle}</small></div>
            <button className="result-add-button" type="button" onClick={() => void playSearchResult(video)} disabled={busy} aria-label={`Play ${video.title}`}>▶</button>
          </div>)}
        </div>}
        <button className="manual-url-toggle" type="button" onClick={() => setShowManualUrl(value => !value)}>{showManualUrl ? "Hide manual URL option −" : "Add using a YouTube link instead +"}</button>
        {showManualUrl && <form className="add-track-form manual-url-form" onSubmit={addVideo}><label htmlFor="video-url">YouTube video URL</label><input id="video-url" value={url} onChange={e => setUrl(e.target.value)} placeholder="Paste YouTube link here" /><label htmlFor="video-title">Track title <span>(optional)</span></label><input id="video-title" value={title} onChange={e => setTitle(e.target.value)} maxLength={160} placeholder="Add a title" /><button className="add-button" disabled={busy || !url.trim()}>＋ Add to playlist</button></form>}
      </div><div className="mobile-queue-panel"><button className="queue-toggle" onClick={() => setExpandedQueue(v => !v)}><strong>Queue</strong><span>{expandedQueue ? "Hide" : "Show"} {expandedQueue ? "−" : "+"}</span></button>{expandedQueue && <div className="queue-list">{music.playlist.length === 0 ? <div className="queue-empty"><span>♫</span><p>Your playlist is empty.</p><small>Add a YouTube video above.</small></div> : music.playlist.map((song,index) => <div className={`queue-item ${song.video_id === current?.video_id ? "active-track" : ""}`} key={song.id}><button className="track-select" onClick={() => void selectSong(song)} disabled={busy}><span className="track-index">{song.video_id === current?.video_id ? "♫" : String(index+1).padStart(2,"0")}</span><span className="queue-name"><strong>{song.title || "YouTube video"}</strong><small>YouTube video</small></span></button><div className="queue-actions"><button className="move-track" aria-label={`Move ${song.title} up`} disabled={busy || index === 0} onClick={() => void moveSong(song, -1)}>↑</button><button className="move-track" aria-label={`Move ${song.title} down`} disabled={busy || index === music.playlist.length - 1} onClick={() => void moveSong(song, 1)}>↓</button><button className="remove-track" aria-label={`Remove ${song.title}`} disabled={busy} onClick={() => void removeSong(song)}>×</button></div></div>)}</div>}</div></aside></div>
      <nav className="mobile-bottom-nav" aria-label="Room navigation">
        <button className={mobileTab === "search" ? "active" : ""} onClick={() => setMobileTab("search")}><span>⌕</span>Search</button>
        <button className={mobileTab === "queue" ? "active" : ""} onClick={() => setMobileTab("queue")}><span>☷</span>Queue <small>{music.playlist.length}</small></button>
        <button className={mobileTab === "room" ? "active" : ""} onClick={() => setMobileTab("room")}><span>♙</span>Room</button>
      </nav>
    </section>}
    <footer className="footer"><span>SYNC MUSIC ROOM</span><span>Private listening experience</span></footer>
  </main>;
}
