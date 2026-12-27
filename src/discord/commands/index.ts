import type { SlashCommandDefinition } from '../context.js';
import { aboutCommand } from './about.js';
import { controlCommands } from './controls.js';
import { libraryCommand } from './library.js';
import { playCommand } from './play.js';
import { playlistCommand } from './playlist.js';
import { queueCommands } from './queue.js';
import { randomCommand } from './random.js';
import { settingsCommand } from './settings.js';

export const ALL_COMMANDS: SlashCommandDefinition[] = [
  aboutCommand,
  playCommand,
  randomCommand,
  ...controlCommands,
  ...queueCommands,
  libraryCommand,
  playlistCommand,
  settingsCommand,
];

export const COMMAND_MAP = new Map<string, SlashCommandDefinition>(
  ALL_COMMANDS.map((cmd) => [cmd.data.name, cmd]),
);
