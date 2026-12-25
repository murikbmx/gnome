# GNOME Shell

## Debian build with a Windows-style desktop

This is a modified GNOME Shell **for Debian**, with a taskbar, start menu and
desktop icons built into the shell. It is not an official GNOME or Debian package.

| Branch | Release | GNOME Shell |
| --- | --- | --- |
| `gnome-48` | Debian 13 (trixie) | 48.7 |
| `gnome-50` | Ubuntu 26.04 LTS | 50.7 |
| `gnome-51` | Debian testing | 51.2 |

**This branch, `gnome-48`, is for Debian 13 (trixie)** and is based on GNOME Shell
48.7. The Debian packaging is in [`debian/`](debian).

### Установка

Только для **Debian 13 (trixie)**, amd64. На других версиях Debian пакеты не подойдут.

1. Скачайте все файлы `.deb` со страницы [релизов](https://github.com/murikbmx/gnome/releases) для Debian 13 (trixie) в пустую папку.
2. Откройте в этой папке терминал и выполните:

   ```
   sudo apt update
   sudo apt install --reinstall ./*.deb
   ```

3. Выйдите из сеанса и войдите снова.

Вместе с оболочкой ставятся значки и папки всех цветов из Ubuntu 26.10 (пакет `yaru-theme-icon`).

Обновление GNOME Shell из Debian заменит эту сборку. Чтобы этого не случилось,
выполните `sudo apt-mark hold gnome-shell gnome-shell-common gnome-shell-extension-prefs`. Обновления безопасности
для этих пакетов тогда тоже не будут ставиться.

Вернуть обычный GNOME Shell:

```
sudo apt-mark unhold gnome-shell gnome-shell-common gnome-shell-extension-prefs
sudo apt install --allow-downgrades gnome-shell/trixie gnome-shell-common/trixie gnome-shell-extension-prefs/trixie
```

### Installation

For **Debian 13 (trixie)**, amd64 only.

1. Download all `.deb` files for Debian 13 (trixie) from the [releases](https://github.com/murikbmx/gnome/releases) into an empty directory.
2. In that directory, run `sudo apt update`, then `sudo apt install --reinstall ./*.deb`.
3. Log out and log in again.

The icons and folders of Ubuntu 26.10, in all colors, are installed as well (`yaru-theme-icon`).

A GNOME Shell update from Debian replaces this build. To prevent that, run
`sudo apt-mark hold gnome-shell gnome-shell-common gnome-shell-extension-prefs`; this also holds back security updates
of these packages. To go back to the GNOME Shell of Debian, run the two commands above.

The rest of this file is the original GNOME Shell README.

## About GNOME Shell

GNOME Shell provides core user interface functions for the GNOME desktop,
like switching to windows and launching applications. GNOME Shell takes
advantage of the capabilities of modern graphics hardware and introduces
innovative user interface concepts to provide a visually attractive and
easy to use experience.

All interactions with the project should follow the [Code of Conduct][conduct].

[conduct]: https://conduct.gnome.org/

## Supported versions

Upstream gnome-shell only supports the most recent stable release series,
the previous stable release series, and the current development release
series. Any older stable release series are no longer supported, although
they may still receive backported security updates in long-term support
distributions. Such support is up to the distributions, though.

Please refer to the [schedule] to see when a new version will be released.

[schedule]: https://release.gnome.org/calendar

## Reporting bugs

Bugs should be reported to the [issue tracking system][bug-tracker].

The [GNOME handbook][bug-handbook] has useful information for creating
effective issue reports.

If you are using extensions, please confirm that an issue still happens
without extensions. To properly disable extensions you can use the
[extensions-app] and then restart your session. Disabling extensions
without a restart is not sufficient to rule out extensions as the
cause of a bug. If an issue can only be reproduced with a certain
extension, please file an issue report against that extension first.

Please note that the issue tracker is meant to be used for
actionable issues only.

For support questions, feedback on changes or general discussions,
you can use:

 - the [#gnome-shell matrix room][matrix-room]
 - the `Desktop` category or `shell` tag on [GNOME Discourse][discourse]

[bug-tracker]: https://gitlab.gnome.org/GNOME/gnome-shell/issues
[bug-handbook]: https://handbook.gnome.org/issues/reporting.html
[extensions-app]: https://apps.gnome.org/Extensions
[matrix-room]: https://matrix.to/#/#gnome-shell:gnome.org
[discourse]: https://discourse.gnome.org

## Feature requests

gnome-shell is a core component of the GNOME desktop experience.
As such, any changes in behavior or appearance only happen in
accordance with the [GNOME design team][design-team].

For major changes, it is best to start a discussion on [discourse]
and reach out on the [#gnome-design matrix room][design-room],
and only involve the issue tracker once agreement has been reached.

In particular mockups must be approved by the design team to be
considered for implementation.

For enhancements that are limited in scope and well-defined,
it is acceptable to directly open a feature request.

When in doubt, it is better to ask before opening an issue.

[design-team]: https://gitlab.gnome.org/Teams/Design
[discourse]: https://discourse.gnome.org
[design-room]: https://matrix.to/#/#gnome-design:gnome.org

## Contributing

To contribute, open merge requests at https://gitlab.gnome.org/GNOME/gnome-shell.

It can be useful to first look at the [GNOME handbook][mr-handbook].

If a change likely requires discussion beyond code review, it is probably better to
open an issue first, or follow the process for [feature requests](#feature-requests).
Otherwise, creating a separate issue is not required.

The following guidelines will help your change to be successfully merged:

 * Keep the change as small as possible. If you can split it into multiple
   merge requests, please do so.
 * Use multiple commits. This makes it easier to review and helps to diagnose
   bugs in the future.
 * Use clear commit messages following the [conventions][commit-messages].
 * Pay attention to the CI results. Merge requests cannot be merged until the
   CI passes.

There's also a [small guide for newcomers][newcomers-contribution-guide] with
a few more basic tips and tricks.

[mr-handbook]: https://handbook.gnome.org/development/change-submission.html
[commit-messages]: docs/commit-messages.md
[newcomers-contribution-guide]: docs/newcomers-contribution-guide.md

## Documentation

 * [Coding style and conventions for javascript][js-style]
 * [Coding style and conventions for C code][c-style]
 * [The GJS Developer Guide][gjs-guide]
 * [Building and Running][building]
 * [Debugging][debugging]

[js-style]: docs/js-coding-style.md
[c-style]: docs/c-coding-style.md
[gjs-guide]: https://gjs.guide
[building]: docs/building-and-running.md
[debugging]: docs/debugging.md

## API Reference

 * [Meta][meta-docs]: Display server and window manager
 * [St][st-docs]: Shell toolkit
 * [Clutter][clutter-docs]: OpenGL based scene graph
 * [Shell][shell-docs]: Non-ui shell objects and utilities
 * See the [mutter page][mutter-docs] for additional documentation

[st-docs]: <https://gnome.pages.gitlab.gnome.org/gnome-shell/st/>
[shell-docs]: <https://gnome.pages.gitlab.gnome.org/gnome-shell/shell/>
[clutter-docs]: <https://mutter.gnome.org/clutter/>
[meta-docs]: <https://mutter.gnome.org/meta/>
[mutter-docs]: <https://mutter.gnome.org>

## License

GNOME Shell is distributed under the terms of the GNU General Public License,
version 2 or later. See the [COPYING][license] file for details.

[license]: COPYING
