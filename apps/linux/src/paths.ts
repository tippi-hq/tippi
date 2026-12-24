import GLib from 'gi://GLib?version=2.0';

export const APP_ID = 'dev.tippi.tippi';

/** What ships with the app: this script, the engine, the web UI, the roles and the icons. */
export const APP_FOLDER = GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]);

/** Where the engine keeps its data (`dataFolder` in the engine's config). */
export const DATA_FOLDER =
  GLib.getenv('TIPPI_HOME') ?? GLib.build_filenamev([GLib.get_user_data_dir(), 'tippi']);

/** The engine's structured log: IDs only, never content. */
export const LOG_FILE = GLib.build_filenamev([GLib.get_user_state_dir(), 'tippi', 'engine.log']);

/** Where project folders are: the page may open files there and nowhere else. */
export const PROJECTS_FOLDER = GLib.build_filenamev([GLib.get_home_dir(), 'tippi']);
