/**
 * What tells the desktop about tippi, for its list of apps or, with `background`, to start it at
 * login. `app` is quoted as the Desktop Entry specification asks, since its folder may have spaces.
 */
export function desktopEntry(app: string, icon: string, background = false): string {
  const quoted = app
    .replace(/[\\"`$]/g, '\\$&')
    .replaceAll('\\', '\\\\')
    .replaceAll('%', '%%');
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=tippi',
    'Comment=Hire AI agents that work on your computer',
    'Categories=Utility;',
    `Icon=${icon.replaceAll('\\', '\\\\')}`,
    // Gone from the list once the user deletes the AppImage.
    `TryExec=${app.replaceAll('\\', '\\\\')}`,
    `Exec="${quoted}"${background ? ' --background' : ''}`,
    // How the desktop knows which windows are tippi's, to show them with its icon.
    'StartupWMClass=dev.tippi.tippi',
    '',
  ].join('\n');
}
