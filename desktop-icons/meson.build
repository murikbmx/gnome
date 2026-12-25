desktop_icons_id = 'org.gnome.Shell.DesktopIcons'

desktop_icons_conf = configuration_data()
desktop_icons_conf.set('gjs', gjs.full_path())
desktop_icons_conf.set('pkgdatadir', pkgdatadir)
desktop_icons_conf.set('id', desktop_icons_id)

configure_file(
  input: 'gnome-shell-desktop-icons.in',
  output: 'gnome-shell-desktop-icons',
  configuration: desktop_icons_conf,
  install_dir: libexecdir,
  install_mode: 'rwxr-xr-x',
)

gnome.compile_resources(
  desktop_icons_id + '.src',
  desktop_icons_id + '.src.gresource.xml',
  dependencies: [config_js],
  source_dir: ['.', '..' / 'js', meson.project_build_root() / 'js'],
  gresource_bundle: true,
  install: true,
  install_dir: pkgdatadir,
)
