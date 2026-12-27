export type TrackOrigin = 'local' | 'youtube' | 'spotify';

export type PlaybackSource = 'local' | 'youtube' | 'pending_spotify';

export type SourcePreference = 'auto' | 'local' | 'youtube' | 'spotify';

export type MatchMethod = 'isrc' | 'exact_norm' | 'fts' | 'yt_search';

export interface TrackRef {
  uid: string;
  origin: TrackOrigin;
  playbackSource: PlaybackSource;
  title: string;
  artist: string;
  album: string | null;
  durationMs: number;
  isLive: boolean;
  requestedBy: string;
  displayUrl: string | null;
  localTrackId: number | null;
  localCodec: string | null;
  replaygainTrackDb: number | null;
  youtubeVideoId: string | null;
  prefetchedStreamUrl?: string | null;
  prefetchedStreamAt?: number | null;
  spotifyTrackId: string | null;
  spotifyIsrc: string | null;
  matchMethod: MatchMethod | null;
}

export interface ResolutionBatch {
  tracks: TrackRef[];
  playlistTitle?: string;
  notice?: string;
}

export type ResolvedPlaybackTarget =
  | {
      kind: 'local';
      filePath: string;
      track: TrackRef;
      replaygainTrackDb: number | null;
    }
  | {
      kind: 'youtube';
      streamUrl: string;
      track: TrackRef;
      resolvedAt: number;
    };

export function formatSourceBadge(track: TrackRef): string {
  if (track.origin === 'local') {
    return track.localCodec ? `LOCAL (${track.localCodec})` : 'LOCAL';
  }
  if (track.origin === 'youtube') {
    return track.isLive ? 'YT (LIVE)' : 'YT';
  }
  if (track.playbackSource === 'local') {
    return track.localCodec ? `SP→LOCAL (${track.localCodec})` : 'SP→LOCAL';
  }
  if (track.playbackSource === 'youtube') {
    return 'SP→YT';
  }
  return 'SPOTIFY';
}
