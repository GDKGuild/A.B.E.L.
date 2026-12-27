import type Database from 'better-sqlite3';
import type {
  AutocompleteInteraction,
  ChatInputCommandInteraction,
  SlashCommandBuilder,
  SlashCommandOptionsOnlyBuilder,
  SlashCommandSubcommandsOnlyBuilder,
} from 'discord.js';
import type { Logger } from 'pino';
import type { GuildAudioManager } from '../audio/manager.js';
import type { AppConfig } from '../config.js';
import type { AbelDb } from '../db/client.js';
import type { LocalLibraryScanner } from '../library/scanner.js';
import type { TrackRouter } from '../resolvers/router.js';
import type { SpotifyMetadataClient } from '../resolvers/spotify.js';
import type { YouTubeResolver } from '../resolvers/youtube.js';
import type { NowPlayingManager } from './nowPlaying.js';
import type { CooldownLimiter } from './permissions.js';

export interface CommandContext {
  config: AppConfig;
  db: AbelDb;
  sqlite: Database.Database;
  scanner: LocalLibraryScanner;
  router: TrackRouter;
  youtube: YouTubeResolver;
  spotify: SpotifyMetadataClient;
  audio: GuildAudioManager;
  nowPlaying: NowPlayingManager;
  cooldowns: CooldownLimiter;
  logger: Logger;
}

export type SlashCommandData =
  SlashCommandBuilder | SlashCommandOptionsOnlyBuilder | SlashCommandSubcommandsOnlyBuilder;

export interface SlashCommandDefinition {
  data: SlashCommandData;
  execute: (interaction: ChatInputCommandInteraction, ctx: CommandContext) => Promise<void>;
  autocomplete?: (interaction: AutocompleteInteraction, ctx: CommandContext) => Promise<void>;
}
