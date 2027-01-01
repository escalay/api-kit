# Changelog

## [1.52.1](https://github.com/escalay/api-kit/compare/v1.52.0...v1.52.1) (2027-01-01)


### Fixed

* **accounts:** show the real address on sign-in pages behind Cloudflare ([#197](https://github.com/escalay/api-kit/issues/197)) ([ec0b4a9](https://github.com/escalay/api-kit/commit/ec0b4a9ab5de831e5d59469a281e4b989fea60e8))

## [1.52.0](https://github.com/escalay/api-kit/compare/v1.51.1...v1.52.0) (2027-01-01)


### New

* **accounts:** let an app list who may sign up before invites exist ([#195](https://github.com/escalay/api-kit/issues/195)) ([e821c30](https://github.com/escalay/api-kit/commit/e821c307e19d49fc31942db9b7ac41598efb8b4c))

## [1.51.1](https://github.com/escalay/api-kit/compare/v1.51.0...v1.51.1) (2026-12-31)


### Fixed

* **init:** update ws in generated Cloudflare starters ([#191](https://github.com/escalay/api-kit/issues/191)) ([64aeb94](https://github.com/escalay/api-kit/commit/64aeb9441a2e37acad6560554f01cf192914afd6))

## [1.51.0](https://github.com/escalay/api-kit/compare/v1.50.1...v1.51.0) (2026-12-31)


### New

* add accounts, an audit log and per-workspace features ([#184](https://github.com/escalay/api-kit/issues/184)) ([710ff84](https://github.com/escalay/api-kit/commit/710ff84b1577c7c3eec79ad24a28dd63a53e7e0d))
* let an app have users of its own, who connect their own apps ([#183](https://github.com/escalay/api-kit/issues/183)) ([c82b282](https://github.com/escalay/api-kit/commit/c82b282120c8632078efd304c58c1369632bbd64))


### Fixed

* **accounts:** preserve shared data and recover interrupted work ([#188](https://github.com/escalay/api-kit/issues/188)) ([36e175a](https://github.com/escalay/api-kit/commit/36e175afa1f7ae5e8e1fc654fed9d68d976bcc74))

## [1.50.1](https://github.com/escalay/api-kit/compare/v1.50.0...v1.50.1) (2026-12-13)


### Fixed

* separate dashboard services and omit idle duration samples ([#180](https://github.com/escalay/api-kit/issues/180)) ([4c0176e](https://github.com/escalay/api-kit/commit/4c0176e32a9aa60791e98442c0b9ee68284c2cfa))

## [1.50.0](https://github.com/escalay/api-kit/compare/v1.49.0...v1.50.0) (2026-12-13)


### New

* switch full-stack apps between Docker and Workers ([#178](https://github.com/escalay/api-kit/issues/178)) ([0cfbd54](https://github.com/escalay/api-kit/commit/0cfbd541d64c273e52de3b7e3ca5d1e7a8db13d4))

## [1.49.0](https://github.com/escalay/api-kit/compare/v1.48.0...v1.49.0) (2026-12-13)


### New

* wire every compatible kit part in a fresh starter ([8bcfa64](https://github.com/escalay/api-kit/commit/8bcfa64b075a9a11a7b7f295eafcd4f3bf769add))

## [1.48.0](https://github.com/escalay/api-kit/compare/v1.47.0...v1.48.0) (2026-12-12)


### New

* test kit upgrades and add approved app deployments ([0035886](https://github.com/escalay/api-kit/commit/00358862e60005a81aa6bb1a1b9d0228f871350d))

## [1.47.0](https://github.com/escalay/api-kit/compare/v1.46.1...v1.47.0) (2026-12-12)


### New

* run all kit parts in Docker and add PostgreSQL support ([ffff835](https://github.com/escalay/api-kit/commit/ffff835fdb57518f24ec423121f0181c9cfe93de))

## [1.46.1](https://github.com/escalay/api-kit/compare/v1.46.0...v1.46.1) (2026-12-01)


### Fixed

* **mcp:** describe a playbook by its whole first paragraph ([#169](https://github.com/escalay/api-kit/issues/169)) ([dd5e46d](https://github.com/escalay/api-kit/commit/dd5e46d198fd6866d4bb59bf274fa2d77ab23cbc))

## [1.46.0](https://github.com/escalay/api-kit/compare/v1.45.2...v1.46.0) (2026-12-01)


### New

* **cli:** kit cli --sdk &lt;dir&gt; for an SDK in its own package ([#167](https://github.com/escalay/api-kit/issues/167)) ([dc6a3b5](https://github.com/escalay/api-kit/commit/dc6a3b5faadd1ddd7d0c155c475dbd58e1d44af1))

## [1.45.2](https://github.com/escalay/api-kit/compare/v1.45.1...v1.45.2) (2026-12-01)


### Fixed

* **cli:** keep --dry-run out of a job's help and its arguments out of the hint ([#163](https://github.com/escalay/api-kit/issues/163)) ([5767580](https://github.com/escalay/api-kit/commit/5767580b552651728b3429cab66f8ea118cf20d6))

## [1.45.1](https://github.com/escalay/api-kit/compare/v1.45.0...v1.45.1) (2026-12-01)


### Fixed

* **cli:** read list examples in help without exponential backtracking ([#161](https://github.com/escalay/api-kit/issues/161)) ([ac52b6c](https://github.com/escalay/api-kit/commit/ac52b6c591f5e46dc116815b1f0b7a23de300d9a))

## [1.45.0](https://github.com/escalay/api-kit/compare/v1.44.2...v1.45.0) (2026-12-01)


### New

* **cli:** wait for slow calls, sign in in the browser, and give jobs ctx.api ([#159](https://github.com/escalay/api-kit/issues/159)) ([fe60fb2](https://github.com/escalay/api-kit/commit/fe60fb280945306c198d556db7ae5e9b093a70b2))


### Documentation

* **upgrading:** say what wal mode asks of an app that copies its database ([#157](https://github.com/escalay/api-kit/issues/157)) ([51610eb](https://github.com/escalay/api-kit/commit/51610ebc90ea06641a4c4fc441f7bca0ffe72239))

## [1.44.2](https://github.com/escalay/api-kit/compare/v1.44.1...v1.44.2) (2026-11-30)


### Faster

* **db:** open file databases in wal mode with normal sync ([#155](https://github.com/escalay/api-kit/issues/155)) ([1e5ad92](https://github.com/escalay/api-kit/commit/1e5ad92d0f0a4aa3320c634a419d8a866689395a))

## [1.44.1](https://github.com/escalay/api-kit/compare/v1.44.0...v1.44.1) (2026-11-30)


### Fixed

* **testing:** never take a static route's last word for a sibling's id ([#153](https://github.com/escalay/api-kit/issues/153)) ([d7fc79f](https://github.com/escalay/api-kit/commit/d7fc79fc9e09b678a81e1bc6558fa4fe3ba12406))

## [1.44.0](https://github.com/escalay/api-kit/compare/v1.43.0...v1.44.0) (2026-11-30)


### New

* **testing:** check that every OpenAPI example works as it is ([#149](https://github.com/escalay/api-kit/issues/149)) ([649644b](https://github.com/escalay/api-kit/commit/649644b6a636bffec2a6cece16399943a6cf45f5))

## [1.43.0](https://github.com/escalay/api-kit/compare/v1.42.0...v1.43.0) (2026-11-30)


### New

* **mcp:** name the tool beside each route a tool error mentions ([#150](https://github.com/escalay/api-kit/issues/150)) ([8a480e9](https://github.com/escalay/api-kit/commit/8a480e989e4dfbfed38af89d886fbaf50b9c4313))

## [1.42.0](https://github.com/escalay/api-kit/compare/v1.41.0...v1.42.0) (2026-11-30)


### New

* **mcp:** check toolsets and let playbooks declare them ([#147](https://github.com/escalay/api-kit/issues/147)) ([17bbbc7](https://github.com/escalay/api-kit/commit/17bbbc787cd3417895b9a823adcfa128978c3828))

## [1.41.0](https://github.com/escalay/api-kit/compare/v1.40.1...v1.41.0) (2026-11-29)


### New

* **mcp:** let clients select toolsets with /mcp?tools=core,flows ([#76](https://github.com/escalay/api-kit/issues/76)) ([5da35eb](https://github.com/escalay/api-kit/commit/5da35ebcb2d70efa57741c373c51dcdacd171ffb))

## [1.40.1](https://github.com/escalay/api-kit/compare/v1.40.0...v1.40.1) (2026-11-29)


### Fixed

* **core:** say what came and where the body is described on a 415 ([#144](https://github.com/escalay/api-kit/issues/144)) ([e5853aa](https://github.com/escalay/api-kit/commit/e5853aa9b661abd3cad432bbb1acedbdffe38a67))

## [1.40.0](https://github.com/escalay/api-kit/compare/v1.39.0...v1.40.0) (2026-11-29)


### New

* **mcp:** answer slow calls as tasks to clients that take the Tasks extension ([#143](https://github.com/escalay/api-kit/issues/143)) ([54ef016](https://github.com/escalay/api-kit/commit/54ef0164fda342d39854db665c6bd18750b40b7a))


### Fixed

* send no-store on a live log follow, and compare webhook signatures in constant time ([#141](https://github.com/escalay/api-kit/issues/141)) ([0c6fa87](https://github.com/escalay/api-kit/commit/0c6fa8762a7f701d41e1f9eb09acb04244465e0c))

## [1.39.0](https://github.com/escalay/api-kit/compare/v1.38.3...v1.39.0) (2026-11-29)


### New

* **events:** an event feed read by seq, followed live, and signed webhooks over it ([#139](https://github.com/escalay/api-kit/issues/139)) ([7c218e7](https://github.com/escalay/api-kit/commit/7c218e7ff19dddb542b26c38ca91865f262990d2))

## [1.38.3](https://github.com/escalay/api-kit/compare/v1.38.2...v1.38.3) (2026-11-29)


### Fixed

* **core:** keep the promise make returns in keptForIsolate ([#137](https://github.com/escalay/api-kit/issues/137)) ([418604d](https://github.com/escalay/api-kit/commit/418604de923562f4b6d7100d38a582ff789cb924))

## [1.38.2](https://github.com/escalay/api-kit/compare/v1.38.1...v1.38.2) (2026-11-29)


### Faster

* build agent documents once per isolate ([#136](https://github.com/escalay/api-kit/issues/136)) ([9393df7](https://github.com/escalay/api-kit/commit/9393df772bc089c87b59ddf9f15dab31994aca5c))
* **db:** check migrations in one round trip when nothing is behind ([#134](https://github.com/escalay/api-kit/issues/134)) ([649f301](https://github.com/escalay/api-kit/commit/649f3019b2026ba24ed1fc89647b7dccc2931b83))

## [1.38.1](https://github.com/escalay/api-kit/compare/v1.38.0...v1.38.1) (2026-11-29)


### Fixed

* **mcp:** send a run that links its result to that link, in MCP and the CLI ([#132](https://github.com/escalay/api-kit/issues/132)) ([eae9fcf](https://github.com/escalay/api-kit/commit/eae9fcf30fbb48169597ee7bf7d5f7aaf1f813e0))

## [1.38.0](https://github.com/escalay/api-kit/compare/v1.37.2...v1.38.0) (2026-11-29)


### New

* **streams:** follow long output by byte offset ([#130](https://github.com/escalay/api-kit/issues/130)) ([960d38d](https://github.com/escalay/api-kit/commit/960d38d7d4a61179969d5158cdd1d7f3cbbcf155))

## [1.37.2](https://github.com/escalay/api-kit/compare/v1.37.1...v1.37.2) (2026-11-29)


### Fixed

* **oauth:** let the API reference sign in with a built-in client ([#127](https://github.com/escalay/api-kit/issues/127)) ([f894a6b](https://github.com/escalay/api-kit/commit/f894a6b887e7767f97d024a92b57f19da8bfc5d1))

## [1.37.1](https://github.com/escalay/api-kit/compare/v1.37.0...v1.37.1) (2026-11-27)


### Fixed

* **mcp:** name the tool that polls a run in the still-working reply ([#125](https://github.com/escalay/api-kit/issues/125)) ([8f1551c](https://github.com/escalay/api-kit/commit/8f1551c704847fdcb4e4ec66b268d088e04b8e97))

## [1.37.0](https://github.com/escalay/api-kit/compare/v1.36.1...v1.37.0) (2026-11-27)


### New

* scopes for keys, with an admin scope ([#123](https://github.com/escalay/api-kit/issues/123)) ([7abcefe](https://github.com/escalay/api-kit/commit/7abcefe7b5d6bada2ee092b3ec71d93328ef04dc))

## [1.36.1](https://github.com/escalay/api-kit/compare/v1.36.0...v1.36.1) (2026-11-25)


### Fixed

* what fresh agents tripped on in the 1.36 trials ([#121](https://github.com/escalay/api-kit/issues/121)) ([6ce227c](https://github.com/escalay/api-kit/commit/6ce227cf1f4b33aa231f771cf62533912eca7b9f))

## [1.36.0](https://github.com/escalay/api-kit/compare/v1.35.0...v1.36.0) (2026-11-25)


### New

* what fresh agents tripped on in the 1.35 trials ([#119](https://github.com/escalay/api-kit/issues/119)) ([15a9e22](https://github.com/escalay/api-kit/commit/15a9e2242a2eaa205dc55121be33fb4709ea724d))

## [1.35.0](https://github.com/escalay/api-kit/compare/v1.34.0...v1.35.0) (2026-11-25)


### New

* what fresh agents tripped on in the 1.33 trials ([#117](https://github.com/escalay/api-kit/issues/117)) ([f34fbc1](https://github.com/escalay/api-kit/commit/f34fbc17fab1d9171ea3a8b4c5b9da439e0f1bc9))

## [1.34.0](https://github.com/escalay/api-kit/compare/v1.33.0...v1.34.0) (2026-11-25)


### New

* **sharing-ui:** share a space from the browser ([#115](https://github.com/escalay/api-kit/issues/115)) ([0eb282a](https://github.com/escalay/api-kit/commit/0eb282a19fcb26f168047f7d5756867573dccf35))

## [1.33.0](https://github.com/escalay/api-kit/compare/v1.32.0...v1.33.0) (2026-11-25)


### New

* what fresh agents tripped on in the 1.32 trials ([#113](https://github.com/escalay/api-kit/issues/113)) ([4948eaf](https://github.com/escalay/api-kit/commit/4948eaf8868b8899fe9d0155d23dabb73e7e234c))

## [1.32.0](https://github.com/escalay/api-kit/compare/v1.31.0...v1.32.0) (2026-11-25)


### New

* **sharing:** share one space with other people's agents ([#112](https://github.com/escalay/api-kit/issues/112)) ([312576c](https://github.com/escalay/api-kit/commit/312576c5b0303aa1e3d23fcff3ded97d6c36979b))


### Fixed

* **core:** a forwarded host with a path never widens a token ([#109](https://github.com/escalay/api-kit/issues/109)) ([a5509d7](https://github.com/escalay/api-kit/commit/a5509d7fca8861c7469b21663b648822b2678003))
* what fresh agents tripped on in the 1.30 trials ([#107](https://github.com/escalay/api-kit/issues/107)) ([8181e42](https://github.com/escalay/api-kit/commit/8181e42d658861c9386772ef793833e432543973))

## [1.31.0](https://github.com/escalay/api-kit/compare/v1.30.1...v1.31.0) (2026-11-24)


### New

* **mcp:** a mount path's parameters reach each tool's call ([#106](https://github.com/escalay/api-kit/issues/106)) ([cf8a31d](https://github.com/escalay/api-kit/commit/cf8a31d5ffd4d2a7cea5ef9c20da2491b560de20))
* **oauth, testing:** what an app's own sign-in page needs ([#103](https://github.com/escalay/api-kit/issues/103)) ([6e3883c](https://github.com/escalay/api-kit/commit/6e3883c965b192bb9c05e3ba350403a02e72b909))
* **oauth:** hold a ticket for a decision made later ([#105](https://github.com/escalay/api-kit/issues/105)) ([c69220d](https://github.com/escalay/api-kit/commit/c69220d40ae241cdd7dc512403bd2549d39ed5ca))

## [1.30.1](https://github.com/escalay/api-kit/compare/v1.30.0...v1.30.1) (2026-11-24)


### Fixed

* never keep a secret shown once for an idempotency replay ([#102](https://github.com/escalay/api-kit/issues/102)) ([3edc8a0](https://github.com/escalay/api-kit/commit/3edc8a009902c4a081c768d7db3ac758694ebac7))


### Documentation

* generated tables, guarded notes, and kit upgrading ([#101](https://github.com/escalay/api-kit/issues/101)) ([cc9735c](https://github.com/escalay/api-kit/commit/cc9735c274d205d70a94aa6e87c258103a92269b))
* one source per fact, with tests that keep it so ([#99](https://github.com/escalay/api-kit/issues/99)) ([fce0a94](https://github.com/escalay/api-kit/commit/fce0a94910a2a97951f395b20e930d0a3c2cadfa))

## [1.30.0](https://github.com/escalay/api-kit/compare/v1.29.0...v1.30.0) (2026-11-24)


### New

* **oauth:** what a sharing part needs, and fewer stored rows ([#95](https://github.com/escalay/api-kit/issues/95)) ([e12394f](https://github.com/escalay/api-kit/commit/e12394f3391c1150d05e7f813eafbeb291d85732))


### Fixed

* eleven bugs found in the 1.29 review ([#93](https://github.com/escalay/api-kit/issues/93)) ([ce19965](https://github.com/escalay/api-kit/commit/ce199657ae09525d7a79a83012de147069d84720))


### Documentation

* a map of every part and one README shape ([#96](https://github.com/escalay/api-kit/issues/96)) ([3fe166e](https://github.com/escalay/api-kit/commit/3fe166ee63440086f689ade86dcba86dc862ad6e))
* name 1.30.0 in the upgrade notes ([#98](https://github.com/escalay/api-kit/issues/98)) ([96fb639](https://github.com/escalay/api-kit/commit/96fb639971c9ec9c5658ded81ac84e5161ad2f2f))
* **skills:** cover every part, a maintainer skill, and sharing rules ([#97](https://github.com/escalay/api-kit/issues/97)) ([9c05c6d](https://github.com/escalay/api-kit/commit/9c05c6d3910e840b13ae378742691f2f02e2c85a))

## [1.29.0](https://github.com/escalay/api-kit/compare/v1.28.0...v1.29.0) (2026-11-23)


### New

* **oauth:** bind each token to the resource it was asked for ([#87](https://github.com/escalay/api-kit/issues/87)) ([280b023](https://github.com/escalay/api-kit/commit/280b02396e622f26de6ec55d070977bed8c6832a))
* **oauth:** let the app decide who approves a sign-in ([#89](https://github.com/escalay/api-kit/issues/89)) ([4c724de](https://github.com/escalay/api-kit/commit/4c724de4fe9562b2ff98533d260d9c410a727219))


### Fixed

* **oauth:** harden the open endpoints for sign-ins by non-owners ([#90](https://github.com/escalay/api-kit/issues/90)) ([887fb3d](https://github.com/escalay/api-kit/commit/887fb3dca80126b562c7c9e2f6cf7a55242a321a))

## [1.28.0](https://github.com/escalay/api-kit/compare/v1.27.1...v1.28.0) (2026-11-22)


### New

* **brand:** one brand on every surface an app serves ([#85](https://github.com/escalay/api-kit/issues/85)) ([323e016](https://github.com/escalay/api-kit/commit/323e016018d6b7dee2a6c32c5b4dc2905aaded7c))

## [1.27.1](https://github.com/escalay/api-kit/compare/v1.27.0...v1.27.1) (2026-11-22)


### Fixed

* **core:** keep only answers worth replaying, never token answers ([#83](https://github.com/escalay/api-kit/issues/83)) ([a9e96cd](https://github.com/escalay/api-kit/commit/a9e96cd13c10c17e9ea995b8b6e4019777e86f4d))
* **core:** read the caller's address one way, chosen by the app ([#82](https://github.com/escalay/api-kit/issues/82)) ([91f1063](https://github.com/escalay/api-kit/commit/91f10630165de89408c6d25ecc9c46bc8d3ce090))

## [1.27.0](https://github.com/escalay/api-kit/compare/v1.26.1...v1.27.0) (2026-11-22)


### New

* **mcp:** add a structured option for when structuredContent is sent ([#78](https://github.com/escalay/api-kit/issues/78)) ([58f82b9](https://github.com/escalay/api-kit/commit/58f82b9ed86e0885fd3eb3420739a6188887f9fb))


### Fixed

* **cli:** count an unchanged file as unchanged, and exit 1 when update keeps one the kit changed ([#79](https://github.com/escalay/api-kit/issues/79)) ([c5663e9](https://github.com/escalay/api-kit/commit/c5663e9c247ac6495a95546404a31ad5094416ba))
* **core:** drop the example noun from the write scope's text ([#77](https://github.com/escalay/api-kit/issues/77)) ([5a7d033](https://github.com/escalay/api-kit/commit/5a7d03382c96d43b2562dd8fd896ebfff2d04e14))
* **oauth:** know a caller by its client and sign-in, not its name ([#81](https://github.com/escalay/api-kit/issues/81)) ([ffd00b1](https://github.com/escalay/api-kit/commit/ffd00b1cf3da80a1dfc3121a8fe28e1429043341))

## [1.26.1](https://github.com/escalay/api-kit/compare/v1.26.0...v1.26.1) (2026-11-21)


### Fixed

* **people:** use an enrolment even when signed in, and never fail on a hook ([#74](https://github.com/escalay/api-kit/issues/74)) ([9d969bf](https://github.com/escalay/api-kit/commit/9d969bfcc65c3dc252902fe63b1fcc590b49e93e))

## [1.26.0](https://github.com/escalay/api-kit/compare/v1.25.0...v1.26.0) (2026-11-21)


### New

* **people:** tell the app when a passkey changes or an owner recovers ([#72](https://github.com/escalay/api-kit/issues/72)) ([85e4b5a](https://github.com/escalay/api-kit/commit/85e4b5a9f4a13ec92117759158734f6fc71a8eb6))

## [1.25.0](https://github.com/escalay/api-kit/compare/v1.24.0...v1.25.0) (2026-11-16)


### New

* **people:** adding a person takes notify, passed to the app's team hook ([#70](https://github.com/escalay/api-kit/issues/70)) ([7f964e6](https://github.com/escalay/api-kit/commit/7f964e64b4e37b3b191fc731bc470395f17e344e))

## [1.24.0](https://github.com/escalay/api-kit/compare/v1.23.0...v1.24.0) (2026-11-16)


### New

* say why a feature that is on cannot work now, and tell apps about team and key changes ([#67](https://github.com/escalay/api-kit/issues/67)) ([066dfa0](https://github.com/escalay/api-kit/commit/066dfa07dc49f4bf54c3d0e011d48876c8a9beb9))


### Documentation

* a neutral example app name in comments, docs and tests ([#68](https://github.com/escalay/api-kit/issues/68)) ([fd6246a](https://github.com/escalay/api-kit/commit/fd6246a508de11431b02b0441e0d1089298e04e4))

## [1.23.0](https://github.com/escalay/api-kit/compare/v1.22.1...v1.23.0) (2026-11-15)


### New

* **people:** name each new passkey after its device and browser ([#65](https://github.com/escalay/api-kit/issues/65)) ([16c0a14](https://github.com/escalay/api-kit/commit/16c0a143acf76f8b9919d6427fc61e880a464354))

## [1.22.1](https://github.com/escalay/api-kit/compare/v1.22.0...v1.22.1) (2026-11-15)


### Fixed

* **setup:** claim errors say what to do next ([#63](https://github.com/escalay/api-kit/issues/63)) ([48273c6](https://github.com/escalay/api-kit/commit/48273c6dc9a9c6f3551419217ed4abd932b10e25))

## [1.22.0](https://github.com/escalay/api-kit/compare/v1.21.1...v1.22.0) (2026-11-14)


### New

* **switches:** the features panel in titled groups, with icons, plan badges and a status line only when it says something ([#61](https://github.com/escalay/api-kit/issues/61)) ([f175abe](https://github.com/escalay/api-kit/commit/f175abe0aa897225481f561f6565176c7d7d3ec8))

## [1.21.1](https://github.com/escalay/api-kit/compare/v1.21.0...v1.21.1) (2026-11-14)


### Fixed

* **switches:** the disabled notice names no page of its own ([#59](https://github.com/escalay/api-kit/issues/59)) ([3252375](https://github.com/escalay/api-kit/commit/325237512d8aac6ca45536c918d4638f89165ba9))

## [1.21.0](https://github.com/escalay/api-kit/compare/v1.20.1...v1.21.0) (2026-11-14)


### New

* **switches:** switched-off setup steps, a panel that picks its features, the app preset asking the switches ([#57](https://github.com/escalay/api-kit/issues/57)) ([2aed829](https://github.com/escalay/api-kit/commit/2aed829ba3fe511f8393a2d30b5464bc48be7451))

## [1.20.1](https://github.com/escalay/api-kit/compare/v1.20.0...v1.20.1) (2026-11-14)


### Fixed

* **switches:** other people's switches only to owners, a feature's middleware only while on ([#55](https://github.com/escalay/api-kit/issues/55)) ([1643b58](https://github.com/escalay/api-kit/commit/1643b58ae424bd056607e1102ad8744d4adde434))

## [1.20.0](https://github.com/escalay/api-kit/compare/v1.19.0...v1.20.0) (2026-11-14)


### New

* switches, feature switches with a React client and license keys for paid features ([#53](https://github.com/escalay/api-kit/issues/53)) ([8a70574](https://github.com/escalay/api-kit/commit/8a705744a21fa27bd772bcd3f119b738cf6846a9))

## [1.19.0](https://github.com/escalay/api-kit/compare/v1.18.0...v1.19.0) (2026-11-13)


### New

* kit button, the Deploy to Cloudflare button for any app, checked and proven ([#51](https://github.com/escalay/api-kit/issues/51)) ([f85b8a8](https://github.com/escalay/api-kit/commit/f85b8a8a136d5ebae8f3deb36af1b0cb012c3f44))

## [1.18.0](https://github.com/escalay/api-kit/compare/v1.17.0...v1.18.0) (2026-11-13)


### New

* new apps refuse a feature that names Cloudflare ([#49](https://github.com/escalay/api-kit/issues/49)) ([165332f](https://github.com/escalay/api-kit/commit/165332fcca60d588b8ea95adbc607c3610cc7082))

## [1.17.0](https://github.com/escalay/api-kit/compare/v1.16.1...v1.17.0) (2026-11-13)


### New

* new apps scan their code and dependencies once public ([#47](https://github.com/escalay/api-kit/issues/47)) ([9d9302d](https://github.com/escalay/api-kit/commit/9d9302d778446a82f1143f9405ca3a2cea534620))
* **repo:** require the checks a called reusable workflow reports ([#45](https://github.com/escalay/api-kit/issues/45)) ([6466252](https://github.com/escalay/api-kit/commit/6466252aab018c1e4f155be2d3298853be7bb391))
* run the shared workflows from escalay/.github in CI ([ba1fbfe](https://github.com/escalay/api-kit/commit/ba1fbfe364787e75962b6a39ad05737531473e4b))

## [1.16.1](https://github.com/escalay/api-kit/compare/v1.16.0...v1.16.1) (2026-11-13)


### Fixed

* **repo:** leave auto-merge out on a repository that can't have rules ([#42](https://github.com/escalay/api-kit/issues/42)) ([e22f843](https://github.com/escalay/api-kit/commit/e22f843e3de5ad9a04872a5769b6ff0d693f6274))


### Documentation

* name the canaries and what to do when one fails ([#44](https://github.com/escalay/api-kit/issues/44)) ([873940a](https://github.com/escalay/api-kit/commit/873940ad99f4726fa3342cc89e272e84be45f86d))

## [1.16.0](https://github.com/escalay/api-kit/compare/v1.15.3...v1.16.0) (2026-11-13)


### New

* kit repo check|apply sets a GitHub repository up as the standard says ([#41](https://github.com/escalay/api-kit/issues/41)) ([4359346](https://github.com/escalay/api-kit/commit/4359346d8f2505810b9de79c1ece093b582b21a8))
* pnpm gate and a pre-push hook in every new app, the same checks as CI ([#38](https://github.com/escalay/api-kit/issues/38)) ([6157a59](https://github.com/escalay/api-kit/commit/6157a59dd3ed732b9f9c493f88c98d380b39e5bb))


### Documentation

* say how changes ship, in every new app and in the standard ([#40](https://github.com/escalay/api-kit/issues/40)) ([becf43e](https://github.com/escalay/api-kit/commit/becf43e301c7a62cf4db6f1a424c0ffccb2506ee))

## [1.15.3](https://github.com/escalay/api-kit/compare/v1.15.2...v1.15.3) (2026-11-13)


### Fixed

* **init:** pin pnpm in new apps from the published package too ([#36](https://github.com/escalay/api-kit/issues/36)) ([87121d5](https://github.com/escalay/api-kit/commit/87121d518a27bf4ea72d1dee21ed314c84e1b3a2))

## [1.15.2](https://github.com/escalay/api-kit/compare/v1.15.1...v1.15.2) (2026-11-13)


### Fixed

* **init:** pin the kit's pnpm in every new app ([#34](https://github.com/escalay/api-kit/issues/34)) ([7c73d88](https://github.com/escalay/api-kit/commit/7c73d88fa7295e49443d3a3b9333131112789c6f))

## [1.15.1](https://github.com/escalay/api-kit/compare/v1.15.0...v1.15.1) (2026-11-13)


### Fixed

* **release:** release pull requests auto-merge, and a tag can be published by hand ([#32](https://github.com/escalay/api-kit/issues/32)) ([3c3b6fa](https://github.com/escalay/api-kit/commit/3c3b6fabf10cfd647602ed8ba88866240569f3e5))

## [1.15.0](https://github.com/escalay/api-kit/compare/v1.14.1...v1.15.0) (2026-11-13)


### New

* every new app starts with CI, Dependabot and a secrets scan ([#31](https://github.com/escalay/api-kit/issues/31)) ([faf2a5d](https://github.com/escalay/api-kit/commit/faf2a5d857e4be2e0b6e6da7b149a34c84c8b8c4))


### Fixed

* **deps:** new apps start on the latest versions, tested on Node 26 ([#29](https://github.com/escalay/api-kit/issues/29)) ([4a3c1d2](https://github.com/escalay/api-kit/commit/4a3c1d2e38ab287c79e913f07a179ce3ac44eb44))

## [1.14.1](https://github.com/escalay/api-kit/compare/v1.14.0...v1.14.1) (2026-11-13)


### Fixed

* skills findable over MCP, and sign-in failures name the command ([#21](https://github.com/escalay/api-kit/issues/21)) ([c2103da](https://github.com/escalay/api-kit/commit/c2103daae06898d9c0b574d22bbb3df24c2cf73b))

## [1.14.0](https://github.com/escalay/api-kit/compare/v1.13.0...v1.14.0) (2026-11-13)


### New

* every app's mcp tools as a command line ([#19](https://github.com/escalay/api-kit/issues/19)) ([1d1b558](https://github.com/escalay/api-kit/commit/1d1b558b95a6753d8216397d4b5494d9d627a2e9))

## [1.13.0](https://github.com/escalay/api-kit/compare/v1.12.1...v1.13.0) (2026-11-13)


### New

* device codes, refresh tokens for claimed agents, and the telemetry part ([#18](https://github.com/escalay/api-kit/issues/18)) ([6f35242](https://github.com/escalay/api-kit/commit/6f35242532391184780ed7582bfc567ade4961f3))
* people and setup parts (passkey sign-in, claiming a deployment, the team) ([#16](https://github.com/escalay/api-kit/issues/16)) ([d5a6d58](https://github.com/escalay/api-kit/commit/d5a6d583b1a5f8b9a2b00ee0385c7a51b8e2bddd))

## [1.12.1](https://github.com/escalay/api-kit/compare/v1.12.0...v1.12.1) (2026-11-12)


### Fixed

* **keys:** examples start like the app's keys, and say every key sees everything ([#14](https://github.com/escalay/api-kit/issues/14)) ([862f97d](https://github.com/escalay/api-kit/commit/862f97dc70bd9faa431f7be916e109529f9481fe))

## [1.12.0](https://github.com/escalay/api-kit/compare/v1.11.0...v1.12.0) (2026-11-12)


### New

* keys, kit sdk, deploy:env and core parts lifted from mailroom ([#12](https://github.com/escalay/api-kit/issues/12)) ([f5770df](https://github.com/escalay/api-kit/commit/f5770dfc93f6a7fcb2f2e9b97a718e7c383e0588))

## [1.11.0](https://github.com/escalay/api-kit/compare/v1.10.1...v1.11.0) (2026-11-12)


### New

* take api keys the app stores itself through storedKeys ([#10](https://github.com/escalay/api-kit/issues/10)) ([199a941](https://github.com/escalay/api-kit/commit/199a9413b7a06c992ec40c6f73bdec8e3b32138b))

## [1.10.1](https://github.com/escalay/api-kit/compare/v1.10.0...v1.10.1) (2026-11-12)


### Fixed

* installing from a repository offers the product's skill, not the developer ones ([#8](https://github.com/escalay/api-kit/issues/8)) ([d20f2f1](https://github.com/escalay/api-kit/commit/d20f2f1d81f801ae85d16f4098ca3b5f108f951e))

## [1.10.0](https://github.com/escalay/api-kit/compare/v1.9.0...v1.10.0) (2026-11-12)


### New

* every app ships its own skills, served over MCP and installable ([#6](https://github.com/escalay/api-kit/issues/6)) ([e1a188a](https://github.com/escalay/api-kit/commit/e1a188ae95521c8a797a05ca8e86fdf94aa164b3))

## [1.9.0](https://github.com/escalay/api-kit/compare/v1.8.0...v1.9.0) (2026-11-12)


### New

* add the app preset, and oxlint and oxfmt for every new app ([#5](https://github.com/escalay/api-kit/issues/5)) ([0d3928a](https://github.com/escalay/api-kit/commit/0d3928a198df85acc810e040401f6c0430fb576e))


### Fixed

* stamp new Workers apps with a date the pinned runtime accepts ([#3](https://github.com/escalay/api-kit/issues/3)) ([174b3cf](https://github.com/escalay/api-kit/commit/174b3cf62019731cd9514358526daa21357d89c8))

## [1.8.0](https://github.com/escalay/api-kit/compare/v1.7.0...v1.8.0) (2026-11-11)


### New

* add npm-release, the release setup any repo installs with shadcn ([9a78bf5](https://github.com/escalay/api-kit/commit/9a78bf5b08fcad6724663c2a15380a5a97739ecd))
* add release:check for versions, tarballs and the npm publisher ([f251e12](https://github.com/escalay/api-kit/commit/f251e1225a23e06cc5a3b1f1baa7caf87d973df8))


### Documentation

* add the npm-release skill for setting up and running releases ([3057d5f](https://github.com/escalay/api-kit/commit/3057d5f60f6fb2cc0950361dcb14f0da29123dcc))
* describe the release cycle, its setup and what to do when it fails ([e848c68](https://github.com/escalay/api-kit/commit/e848c68318604616c255e16c76267936547ccba2))
