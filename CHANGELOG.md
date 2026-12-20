# Changelog

All notable changes to this plugin are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project
adheres to [Semantic Versioning](https://semver.org).

## [0.3.2](https://github.com/pkloehn1/lastmile/compare/v0.3.1...v0.3.2) (2026-12-20)


### Bug Fixes

* **hooks:** identify a creation's target one way and approve it from a list ([b9135cf](https://github.com/pkloehn1/lastmile/commit/b9135cf13dccd53776bc49f147412eecde13897e))
* **hooks:** ignore owner and repo on a merge request tool ([b64a4f2](https://github.com/pkloehn1/lastmile/commit/b64a4f23c143924e99aae269cfbda9c4f190baf6))
* **hooks:** judge a creation in the repository it targets and stop gating issues ([63cee7e](https://github.com/pkloehn1/lastmile/commit/63cee7ed019282d2af33d089a3f3f124981b6c5f))
* **hooks:** judge and approve a creation by the repository and branch it targets ([8153b82](https://github.com/pkloehn1/lastmile/commit/8153b82e01f3cd404f92a3896cc708ff15f89fdc))
* **hooks:** read a variable given through env and refuse a clustered repository flag ([0157867](https://github.com/pkloehn1/lastmile/commit/0157867f7591a5d69e2e1f348638120ce94a36bc))
* **hooks:** refuse a creation that names its repository two ways ([72bdd85](https://github.com/pkloehn1/lastmile/commit/72bdd8510aaa8b7b2dbf33dc874ebe9ae2982cc8))
* **hooks:** refuse a creation whose repository the gate cannot read for certain ([aa457c0](https://github.com/pkloehn1/lastmile/commit/aa457c087103bfbb61f01138992e04b745fe3a8e))
* **hooks:** refuse a flag, variable or directory option the gate may be misreading ([2df8bf6](https://github.com/pkloehn1/lastmile/commit/2df8bf655bbe938279ce5a8b1119e576bc560910))

## [0.3.1](https://github.com/pkloehn1/lastmile/compare/v0.3.0...v0.3.1) (2026-12-13)


### Bug Fixes

* **hooks:** let a new split approval replace an expired one ([a8713a3](https://github.com/pkloehn1/lastmile/commit/a8713a3166a12f8d03602f7f5e0c1af18d6fb060))
* **hooks:** let a new split approval replace an expired one ([0111e6b](https://github.com/pkloehn1/lastmile/commit/0111e6bd9d64a40c57f4bc15802a1865101517d1))
* **hooks:** say which messages and which minute a split approval counts ([5ffbdba](https://github.com/pkloehn1/lastmile/commit/5ffbdba96f33bdd1031d44494e2cdb01e5e1f4a8))
* **hooks:** state a split approval's expiry as the turn count has it ([ef1ff51](https://github.com/pkloehn1/lastmile/commit/ef1ff511029e04da1b2258fe30c45dd7feb76d68))

## [0.3.0](https://github.com/pkloehn1/lastmile/compare/v0.2.0...v0.3.0) (2026-12-05)


### Features

* **hooks:** count branches made this session as open work while unpushed ([c22a6ec](https://github.com/pkloehn1/lastmile/commit/c22a6ec8e9a32f4845a1b0e1c56f3f892be40296))


### Bug Fixes

* **hooks:** count only a session branch's own unpushed commits ([946c36c](https://github.com/pkloehn1/lastmile/commit/946c36c9f33545cadbdd3298a996553e398fa9ff))
* **hooks:** count the current branch when the branch listing fails ([7ac99c5](https://github.com/pkloehn1/lastmile/commit/7ac99c52b32e6352ba0b3e80bd9de84687391789))
* **hooks:** judge a creation in the repository its command runs in ([9f6e0ef](https://github.com/pkloehn1/lastmile/commit/9f6e0ef04dc3000026ed909540ce8877408bfda2))
* **hooks:** name the worktree holding the branch, and state the full test ([170c8da](https://github.com/pkloehn1/lastmile/commit/170c8da97777907bac9977c2d6b385c624d7cf3a))
* **hooks:** treat two spellings of one directory as one repository ([c8c9f7f](https://github.com/pkloehn1/lastmile/commit/c8c9f7f27251cf9ee037c686957384f5a4035527))

## [0.2.0](https://github.com/pkloehn1/lastmile/compare/v0.1.0...v0.2.0) (2026-11-30)


### Features

* **hooks:** count your open GitLab merge requests as open work ([4697052](https://github.com/pkloehn1/lastmile/commit/4697052a00435a2d97db7c11eee75dcb780aeaae)), closes [#12](https://github.com/pkloehn1/lastmile/issues/12)
* **hooks:** enforce the gate's checkable rungs with Node hooks ([be6560f](https://github.com/pkloehn1/lastmile/commit/be6560f75daf42c459da189141c229510f6c7aec)), closes [#12](https://github.com/pkloehn1/lastmile/issues/12)
* **hooks:** reach every lastmile action by slash command or ordinary words ([8ed18a7](https://github.com/pkloehn1/lastmile/commit/8ed18a7a37a6b1579b3bb95c877e172b1237d68d)), closes [#12](https://github.com/pkloehn1/lastmile/issues/12)
* ship hooks so the gate reaches subagents and survives the session-start size limit ([fe7d4cc](https://github.com/pkloehn1/lastmile/commit/fe7d4cc8ed5e6ecd22901024f0cebc83a2dd34e5))


### Bug Fixes

* **hooks:** close three gaps the confirmation found ([050bab8](https://github.com/pkloehn1/lastmile/commit/050bab84bbe0a80f7382fb1edaec2a36658a1810)), closes [#12](https://github.com/pkloehn1/lastmile/issues/12)
* **hooks:** deny a creation when open work cannot be read ([bf1df38](https://github.com/pkloehn1/lastmile/commit/bf1df3856fb4f57ccf5cc0b34f9e20b736fa1649)), closes [#12](https://github.com/pkloehn1/lastmile/issues/12)
* **hooks:** end-of-turn check blocks once, in the main session only ([fe6f7e4](https://github.com/pkloehn1/lastmile/commit/fe6f7e4d7129c57ebee2802e05c14cb674073391)), closes [#12](https://github.com/pkloehn1/lastmile/issues/12)
* **hooks:** read the plugin's text files whatever their line ends ([34e9c99](https://github.com/pkloehn1/lastmile/commit/34e9c99b39715d0969a5148e9c95f15ad7708813)), closes [#12](https://github.com/pkloehn1/lastmile/issues/12)
* **hooks:** say plainly what happened, and why a check failed ([9719569](https://github.com/pkloehn1/lastmile/commit/9719569c1edd74c16464f3667b250e81c0db410c)), closes [#12](https://github.com/pkloehn1/lastmile/issues/12)
* **hooks:** see the creations and the open work the gate missed ([26f9d88](https://github.com/pkloehn1/lastmile/commit/26f9d88772ee62abc081e0f3792830f8beb17b40)), closes [#12](https://github.com/pkloehn1/lastmile/issues/12)
* **hooks:** set refusals out as short sections, and ask for the split line ([1559a7c](https://github.com/pkloehn1/lastmile/commit/1559a7c979b9f5992783f0f3113e646bd01a7cda)), closes [#12](https://github.com/pkloehn1/lastmile/issues/12)
* say the gate has eight rungs in the plugin manifest ([0de36e7](https://github.com/pkloehn1/lastmile/commit/0de36e7ac730d7caab0bf7d9c2ce321e53d2a74c)), closes [#12](https://github.com/pkloehn1/lastmile/issues/12)
* **test:** run the suite on Node 22, which takes no directory after --test ([817e976](https://github.com/pkloehn1/lastmile/commit/817e976d8b9ee6f6d7e48ef10e58e19a7b75b291)), closes [#12](https://github.com/pkloehn1/lastmile/issues/12)

## [0.1.0] - 2026-10-10

### Added

- `lastmile` skill (open Agent Skills format): a behavioural harness that stops
  an agent deferring the last mile of work. A seven-rung gate runs before
  reporting completion, deferring anything, or opening a branch, issue or merge
  request; a bundle test decides whether adjacent work travels with the change;
  an avoidance test catches large work done to dodge small work. Composes with
  `blastradius` (how much process a change earns) and `ponytail` (how much to
  build).
- Packaging as a single-plugin marketplace, so the skill installs and updates
  through `claude plugin` instead of a copied directory.
- CI inherited from the `techdocs-authoring` template: manifest-driven SemVer
  release via release-please, structural validation of plugin and skill
  frontmatter, and CodeQL scanning of GitHub Actions workflows.
