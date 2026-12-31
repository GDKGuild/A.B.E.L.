import type Database from 'better-sqlite3';
import type { VoiceState } from 'discord.js';
import type { Logger } from 'pino';
import type { AbelDb } from '../db/client.js';
import type { TrackRouter } from '../resolvers/router.js';
import { GuildAudioController, type ControllerCallbacks } from './controller.js';

export interface GuildAudioManagerDeps {
  db: AbelDb;
  sqlite: Database.Database;
  router: TrackRouter;
  ffmpegPath: string;
  logger: Logger;
  callbacks?: ControllerCallbacks;
}

function countHumansInVoiceChannel(
  guild: VoiceState['guild'],
  channelId: string,
  botUserId: string,
): number {
  let count = 0;
  for (const state of guild.voiceStates.cache.values()) {
    if (state.channelId !== channelId) continue;
    if (state.id === botUserId) continue;
    if (state.member?.user.bot) continue;
    count += 1;
  }
  return count;
}

export class GuildAudioManager {
  private readonly controllers = new Map<string, GuildAudioController>();

  public constructor(private readonly deps: GuildAudioManagerDeps) {}

  public get(guildId: string): GuildAudioController | undefined {
    return this.controllers.get(guildId);
  }

  public getOrCreate(guildId: string): GuildAudioController {
    const existing = this.controllers.get(guildId);
    if (existing && existing.getState() !== 'DISCONNECTED') {
      return existing;
    }

    const controller = new GuildAudioController({
      guildId,
      db: this.deps.db,
      sqlite: this.deps.sqlite,
      router: this.deps.router,
      ffmpegPath: this.deps.ffmpegPath,
      logger: this.deps.logger,
      callbacks: {
        onTrackStart: this.deps.callbacks?.onTrackStart,
        onTrackStateChange: this.deps.callbacks?.onTrackStateChange,
        onNotice: this.deps.callbacks?.onNotice,
        onDisconnect: async (id, reason) => {
          if (this.controllers.get(id) === controller) {
            this.controllers.delete(id);
          }
          await this.deps.callbacks?.onDisconnect?.(id, reason);
        },
      },
    });

    this.controllers.set(guildId, controller);
    return controller;
  }

  public handleVoiceStateUpdate(
    oldState: VoiceState,
    newState: VoiceState,
    botUserId: string,
  ): void {
    const guildId = newState.guild.id;
    const controller = this.controllers.get(guildId);
    if (!controller) return;

    // Bot itself was moved or disconnected
    if (newState.id === botUserId) {
      if (!newState.channelId) {
        this.controllers.delete(guildId);
        controller.disconnect('Removed from the voice channel.');
        return;
      }
      if (oldState.channelId !== newState.channelId) {
        controller.updateVoiceChannelId(newState.channelId);
        const humans = countHumansInVoiceChannel(newState.guild, newState.channelId, botUserId);
        controller.handleVoiceChannelOccupancy(humans);
      }
      return;
    }

    const botChannelId = controller.getVoiceChannelId();
    if (!botChannelId) return;

    if (oldState.channelId === botChannelId || newState.channelId === botChannelId) {
      const humans = countHumansInVoiceChannel(newState.guild, botChannelId, botUserId);
      controller.handleVoiceChannelOccupancy(humans);
    }
  }

  public activeCount(): number {
    return this.controllers.size;
  }

  public shutdownAll(): void {
    for (const [guildId, controller] of this.controllers.entries()) {
      try {
        controller.destroy();
      } catch (error: unknown) {
        this.deps.logger.error(
          { guildId, err: error },
          'Error destroying guild controller on shutdown',
        );
      }
    }
    this.controllers.clear();
  }
}
