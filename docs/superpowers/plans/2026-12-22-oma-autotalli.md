# Oma autotalli: työvaiheet

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Lapsi saa maalissa yllätyspaketin ja koristelee palkinnoilla oman autonsa omassa tallissa.

**Architecture:** Säännöt ja tallennus ovat puhtaassa moduulissa `Garage.ts`, jota testataan ilman selainta. Talli on oma `THREE.Scene`, johon pelaajan auto siirretään käynnin ajaksi, joten kaupungin yö, lumi ja jälkikäsittely eivät vaikuta siihen. `main.ts` vain yhdistää osat.

**Tech Stack:** TypeScript 5.7, Three.js ^0.175 (`DecalGeometry`, `RoomEnvironment`), WebAudio, Vitest 3. Ei uusia riippuvuuksia.

**Spec:** `docs/superpowers/specs/2026-12-22-oma-autotalli-design.md` (Timo hyväksyi 22.12.2026)

## Global Constraints

- Palkintoja on 24: 8 maalausta, 10 tarraa ja 6 torvea. Nykyiset 4 väriä ovat aina käytössä.
- Kaikilla puuttuvilla palkinnoilla on sama todennäköisyys, eikä sama palkinto tule kahdesti.
- Palkinnot eivät vaikuta ajettavuuteen. Mitään ei voi ostaa.
- Vastustajiin ja haamuautoon ei tule tarroja, erikoispintoja eikä torvia.
- Tallin ja paketin tekstit ovat suomeksi, muu peli pysyy englanninkielisenä.
- localStorage-avain on `oulu_garage`. Viallinen tai puuttuva tallennus ei saa kaataa peliä.
- Tarrat lisäävät enintään 4 piirtokutsua. Ei uusia ääni- tai kuvatiedostoja.
- Testit: `npx vitest run tests/<tiedosto>`, tyypit: `npx tsc -p tsconfig.test.json`. Koko `npm test` ja `npm run build` ajetaan vaiheessa 7.

## Review Focus

1. "Avaa" painetaan nopeasti kahdesti: yksi paketti kuluu ja yksi palkinto tulee (vaihe 6).
2. Peli suljetaan maalin ja avaamisen välissä: paketti on tallella (vaihe 6).
3. Paketteja olisi enemmän kuin palkintoja jäljellä: ylimääräiset poistuvat, eikä tyhjää pakettia synny (vaihe 1).
4. Enter, V, R tai ratin Start tallissa: ajo ei käynnisty eikä asetus muutu (vaihe 5).
5. Tallista poistutaan yöllä tai lumella: rata, valot ja auto palaavat ennalleen (vaihe 5).

## Tiedostot

| Tiedosto | Vastuu |
|---|---|
| Uusi `src/game/Garage.ts` | Palkintoluettelo, paketit, arvonta, valinnat, tallennusmuoto |
| Uusi `src/game/CarStickers.ts` | Tarrakuvien piirto ja kiinnitys koriin |
| Uusi `src/game/HornSounds.ts` | Kuuden torven synteesi |
| Uusi `src/game/GarageScene.ts` | Tallin 3D-näkymä ja kamera |
| Uusi `src/game/GarageHUD.ts` | Tallin painikkeet ja paketin avaus |
| Muutos `src/main.ts` | Vaihe `garage`, pakettien myöntäminen, tallennus, QA-koukut |
| Muutos `GoldenHourScene.ts`, `EngineAudio.ts`, `InputController.ts`, `HUD.ts`, `DriftHUD.ts`, `style.css` | Pienet liitoskohdat |

---

### Task 1: Säännöt ja tallennus

**Files:** Create `src/game/Garage.ts`. Test `tests/Garage.test.ts`.

**Interfaces:**
- Consumes: `KidsCupProgress` (`KidsCup.ts`).
- Produces:

```ts
export type PaintFinish = 'gloss' | 'metallic' | 'matte' | 'pearl' | 'aurora';
export interface CarPaint { id: string; name: string; hex: string; finish: PaintFinish }
export type StickerSlot = 'doors' | 'hood' | 'roof';
export type Prize =
  | ({ kind: 'paint' } & CarPaint)
  | { kind: 'sticker'; id: string; name: string }
  | { kind: 'horn'; id: string; name: string };
export interface GarageState {
  unlocked: string[]; packages: number; paint: string;
  stickers: Record<StickerSlot, string | null>; horn: string | null;
  seeded: boolean; // aiempien voittojen paketit on annettu
}
export type FinishedRun =
  | { kind: 'race'; position: number; rivals: number }
  | { kind: 'drift'; score: number; stars: number };
export const GARAGE_STORAGE_KEY = 'oulu_garage';
export const FACTORY_PAINTS: CarPaint[]; // 4 nykyistä, finish 'gloss'
export const PRIZES: Prize[];
export function freshGarage(): GarageState;
export function parseGarage(raw: string | null): GarageState;
export function serializeGarage(s: GarageState): string;
export function lockedPrizes(s: GarageState): Prize[];
export function packagesFor(run: FinishedRun): number;
export function awardPackages(s: GarageState, count: number): GarageState;
export function seedFromKidsCup(s: GarageState, p: KidsCupProgress): GarageState;
export function openPackage(s: GarageState, rnd: number): { state: GarageState; prize: Prize | null }; // rnd 0..1
export function getPaint(id: string): CarPaint; // tuntematon -> guards-red
export function selectPaint(s: GarageState, id: string): GarageState;
export function selectSticker(s: GarageState, slot: StickerSlot, id: string | null): GarageState;
export function selectHorn(s: GarageState, id: string): GarageState;
export function applyPrize(s: GarageState, id: string): GarageState; // tarra konepeltiin
```

Tunnukset ja nimet:
- Tehdasvärit: `guards-red`, `gt-silver`, `gentian-blue`, `racing-yellow` (nimet ja sävyt `PORSCHE_PAINTS`-listasta).
- Maalaukset: `gold` Kulta `#d4a017` metallic, `pink` Pinkki `#ff4fa3` gloss, `turquoise` Turkoosi `#12c9b5` gloss, `lime` Limenvihreä `#8fe01a` gloss, `purple` Violetti `#6a1fc2` gloss, `matte-black` Mattamusta `#17181b` matte, `pearl-white` Helmenvalkoinen `#f4f1ea` pearl, `aurora` Revontuli `#1fbf8f` aurora.
- Tarrat: `bolt` Salama, `star` Tähti, `flames` Liekit, `stripes` Kilparaidat, `heart` Sydän, `snowflake` Lumihiutale, `reindeer` Poro, `shark` Hai, `dragon` Lohikäärme, `seven` Numero 7.
- Torvet: `duck` Ankka, `ship` Laiva, `train` Juna, `clown` Klovni, `cow` Lehmä, `robot` Robotti.

- [ ] **Step 1: Kirjoita testit**

```ts
const all = () => awardPackages(freshGarage(), 24);

it('has 8 paints, 10 stickers and 6 horns with unique ids', () => {
  const n = (k: string) => PRIZES.filter((p) => p.kind === k).length;
  expect([n('paint'), n('sticker'), n('horn')]).toEqual([8, 10, 6]);
  expect(new Set([...PRIZES, ...FACTORY_PAINTS].map((p) => p.id)).size).toBe(28);
});
it.each([
  [{ kind: 'race', position: 4, rivals: 3 }, 1],
  [{ kind: 'race', position: 1, rivals: 3 }, 2],
  [{ kind: 'race', position: 1, rivals: 0 }, 1], // yksin ajettu
  [{ kind: 'drift', score: 0, stars: 0 }, 0],
  [{ kind: 'drift', score: 1, stars: 0 }, 1],
  [{ kind: 'drift', score: 60000, stars: 3 }, 2],
] as Array<[FinishedRun, number]>)('packages for %j', (run, n) => expect(packagesFor(run)).toBe(n));
it('never repeats a prize and finds all 24', () => {
  let s = all(); const got: string[] = [];
  for (let i = 0; i < 24; i++) { const r = openPackage(s, (i * 0.37) % 1); s = r.state; got.push(r.prize!.id); }
  expect(new Set(got).size).toBe(24);
  expect(lockedPrizes(s)).toEqual([]);
  expect(awardPackages(s, 2).packages).toBe(0);
});
it('picks evenly: rnd maps straight to the locked list', () => {
  expect(openPackage(all(), 0).prize!.id).toBe(PRIZES[0].id);
  expect(openPackage(all(), 0.9999).prize!.id).toBe(PRIZES[23].id);
  expect(openPackage(all(), 1).prize!.id).toBe(PRIZES[23].id);
});
it('drops packages beyond the prizes left', () => expect(awardPackages(freshGarage(), 30).packages).toBe(24));
it('opening without packages changes nothing', () => {
  const s = freshGarage(); expect(openPackage(s, 0.5)).toEqual({ state: s, prize: null });
});
it('gives one package per Kids Cup level already won, once', () => {
  const p = { ...freshKidsProgress(), best: [1, 1, 2, null, null] };
  const s = seedFromKidsCup(freshGarage(), p);
  expect([s.packages, s.seeded]).toEqual([2, true]);
  expect(seedFromKidsCup(s, p).packages).toBe(2);
});
it('refuses locked choices', () => {
  const s = freshGarage();
  expect(selectPaint(s, 'gold')).toEqual(s);
  expect(selectSticker(s, 'roof', 'bolt')).toEqual(s);
  expect(selectHorn(s, 'duck')).toEqual(s);
});
it('allows one sticker in many slots, clearing a slot, and puts a new sticker on the hood', () => {
  let s = applyPrize({ ...freshGarage(), unlocked: ['bolt'] }, 'bolt');
  s = selectSticker(s, 'roof', 'bolt');
  expect(s.stickers).toEqual({ doors: null, hood: 'bolt', roof: 'bolt' });
  expect(selectSticker(s, 'hood', null).stickers.hood).toBeNull();
});
it.each([null, '', '{', '[]', '{"packages":-3,"unlocked":["nope"],"paint":"gold"}'])('survives bad save %j', (raw) =>
  expect(parseGarage(raw)).toEqual(freshGarage()));
it('round-trips a save', () => {
  const s = applyPrize(openPackage(all(), 0).state, PRIZES[0].id);
  expect(parseGarage(serializeGarage(s))).toEqual(s);
});
```

- [ ] **Step 2:** `npx vitest run tests/Garage.test.ts`. Odotus: FAIL, moduuli puuttuu.
- [ ] **Step 3:** Toteuta `Garage.ts` yllä olevilla allekirjoituksilla. Funktiot eivät muuta syötettään. `parseGarage` hylkää lukitut ja tuntemattomat valinnat ja rajaa pakettimäärän jäljellä oleviin palkintoihin.
- [ ] **Step 4:** Aja sama testi. Odotus: PASS.
- [ ] **Step 5:** Commit `Garage rules: packages, prizes and saved look`.

### Task 2: Torvet

**Files:** Create `src/game/HornSounds.ts`. Modify `EngineAudio.ts`, `InputController.ts`, `main.ts`, `HUD.ts` (näppäinohjeet). Test `tests/InputController.test.ts`, `tests/HornSounds.test.ts`.

**Interfaces:**
- Produces: `playHorn(ctx: BaseAudioContext, out: AudioNode, id: string): { duration: number; stop(): void } | null` (tuntematon tunnus -> `null`), `EngineAudio.playHorn(id: string | null): void`, `WheelActionCallbacks.onHorn: () => void`.

- [ ] **Step 1:** Muuta nykyinen testi "maps B / RB to handbrake" muotoon "maps B to handbrake" ja lisää testi "RB sounds the horn once per press and is not a handbrake": RB alas kahdessa peräkkäisessä pollissa vaiheessa `racing` -> `onHorn` kutsuttu 1 kerran ja `handbrake === false`; vapautus ja uusi painallus -> 2 kertaa; vaiheessa `menu` -> ei kutsuja. A ja B toimivat yhä käsijarruna.
- [ ] **Step 2:** `HornSounds.test.ts`: valekontekstilla jokainen `PRIZES`-torvi palauttaa keston 0.2–2.0 s, ja `'nope'` palauttaa `null`.
- [ ] **Step 3:** Aja molemmat. Odotus: FAIL.
- [ ] **Step 4:** Toteuta. `EngineAudio.playHorn` ohjaa äänen `compressor`-solmuun (mykistys toimii siten valmiiksi) ja pysäyttää edellisen torven ennen uutta. RB ja näppäin `KeyF` (ei `e.repeat`) soittavat vaiheissa `countdown`, `racing` ja `podium`, eivät valokuvatilassa. `null` ei tee mitään. Lisää HUDin ohjeriville `F Horn`.
- [ ] **Step 5:** Aja testit. Odotus: PASS. Commit `Horns on F and wheel RB`.

### Task 3: Maalaukset ja muistettu väri

**Files:** Modify `GoldenHourScene.ts`, `OpponentCars.ts` (vain jos testi vaatii), `HUD.ts`, `main.ts`. Test `tests/OpponentCars.test.ts`, `tests/CarPaint.test.ts`.

**Interfaces:**
- Consumes: `CarPaint`, `getPaint`, `selectPaint`, `parseGarage`, `serializeGarage`.
- Produces: `applyCarPaint(mat: THREE.MeshStandardMaterial, paint: CarPaint): void` (`GoldenHourScene.ts`), `HUD.setActivePaint(hex: string): void`, ja `main.ts`:n sisällä `garage: GarageState`, `updateGarage(next: GarageState): void` (tallentaa ja päivittää auton).

Pinnat (roughness / metalness): gloss 0.13 / 0.26, metallic 0.22 / 0.85, matte 0.75 / 0.1 ilman clearcoatia, pearl 0.18 / 0.35 ja iridescence 0.4, aurora 0.15 / 0.5 ja iridescence 1.0. Clearcoat on muissa kuin mattapinnassa 1.0. Jos materiaali ei ole `MeshPhysicalMaterial`, clearcoat ja iridescence ohitetaan; auroran näkyvyys tarkistetaan kuvasta vaiheessa 7.

- [ ] **Step 1:** Testit: jokaisella `FACTORY_PAINTS`- ja `PRIZES`-maalauksella `pickOpponentPaints(hex, 5)` antaa 5 eri väriä; `applyCarPaint` aurora -> guards-red palauttaa roughness 0.13, metalness 0.26, clearcoat 1, iridescence 0.
- [ ] **Step 2:** Aja. Odotus: FAIL.
- [ ] **Step 3:** Toteuta. Tallennettu ulkonäkö asetetaan vasta vastustajien ja haamuauton kloonauksen jälkeen. HUDin väripisteet kutsuvat `selectPaint`iä. localStorage luetaan ja kirjoitetaan try/catchissa kuten `loadKidsProgress`.
- [ ] **Step 4:** Aja. Odotus: PASS. Commit `Special paints and remembered car colour`.

### Task 4: Tarrat

**Files:** Create `src/game/CarStickers.ts`. Modify `main.ts` (`updateGarage`). Test `tests/CarStickers.test.ts`.

**Interfaces:**
- Consumes: `StickerSlot`, `CarRig`.
- Produces: `drawSticker(ctx: CanvasRenderingContext2D, id: string, size: number): void` ja

```ts
export class CarStickers {
  constructor(rig: CarRig, textureFor?: (id: string) => THREE.Texture);
  set(stickers: Record<StickerSlot, string | null>): void; // rakentaa vain muuttuneet paikat
}
```

Auton etuosa osoittaa suuntaan -z. Kuvan yläreuna: ovissa ylös (+y), konepellissä kohti tuulilasia (+z), katolla eteenpäin (-z), jotta takakamera näkee katon tarran oikein päin.

- [ ] **Step 1:** Testit laatikkokorilla (`fakeRig`in tapaan, testitekstuuri syötetään): `doors` tuottaa 2 meshiä, `hood` ja `roof` yhden, kaikki kolme yhteensä 4; `null` poistaa meshit ja vapauttaa geometrian; sama valinta uudestaan ei luo uusia; molempien ovien U-koordinaatti kasvaa katsojan vasemmalta oikealle (ei peilikuvaa); ennen `set`-kutsua otettu `cloneCarRig` ei sisällä tarroja.
- [ ] **Step 2:** Aja. Odotus: FAIL.
- [ ] **Step 3:** Toteuta `DecalGeometry`llä. Projisoi vain `Mat_CarPaint`-pintoihin auton omassa koordinaatistossa, hylkää projektorista poispäin osoittavat kolmiot ja lisää tulos `bodyGroup`iin. Mittaa projektorien paikat oikeasta `porsche_911.glb`:stä. Materiaali: valaistu, läpinäkyvä, `polygonOffset`, `depthWrite: false`. Tekstuuri 512 px, välimuistissa tunnuksittain.
- [ ] **Step 4:** Aja. Odotus: PASS. Commit `Stickers on doors, hood and roof`.

### Task 5: Talli

**Files:** Create `src/game/GarageScene.ts`, `src/game/GarageHUD.ts`. Modify `main.ts`, `InputController.ts` (`InputPollContext.racePhase`), `HUD.ts`, `style.css`. Test `tests/InputController.test.ts`.

**Interfaces:**
- Consumes: vaiheiden 1–4 rajapinnat.
- Produces:

```ts
export class GarageScene {
  constructor(renderer: THREE.WebGLRenderer);
  enter(rig: CarRig): void; // siirtää auton talliin ja muistaa vanhan vanhemman
  exit(): void;             // palauttaa auton
  render(dt: number): void; // kamera kiertää autoa, 12 s kierros
  focus(slot: StickerSlot | null): void;
}
export interface GarageHudCallbacks {
  onPaint(id: string): void; onSticker(slot: StickerSlot, id: string | null): void; onHorn(id: string): void;
  onOpenPackage(): Prize | null; onApplyPrize(id: string): void; onExit(): void;
}
export class GarageHUD {
  constructor(root: HTMLElement, cb: GarageHudCallbacks);
  show(state: GarageState): void; update(state: GarageState): void; hide(): void;
}
```

`HUD`: `HudCallbacks.onOpenGarage: () => void` ja `setGaragePackages(count: number): void` (valikon painike "Oma autotalli", merkki näkyy kun count > 0). `main.ts`: `openGarage(): boolean`, `closeGarage(): void`. QA-koukut: `getGarage()`, `setGarage(partial | null)`, `openGarage()`, `closeGarage()`.

- [ ] **Step 1:** Testi: vaiheessa `garage` ratin Start, A, X, Y, LB ja RB eivät kutsu mitään, ja Back kutsuu `onExitToMenu` kerran.
- [ ] **Step 2:** Aja. Odotus: FAIL.
- [ ] **Step 3:** Toteuta syötteet. Näppäimistöllä tallissa toimivat vain Esc ja M.
- [ ] **Step 4:** Toteuta näkymä. Tallilla on oma `THREE.Scene`, `RoomEnvironment` ja lattia, ja se piirretään suoraan `renderer`illä. `openGarage` onnistuu vaiheista `menu` ja `finished`, sammuttaa `nightLights`in ja hiljentää moottorin. `closeGarage` palauttaa auton, kutsuu `applyConditions()` ja palaa `exitToMenu`n kautta valikkoon.
- [ ] **Step 5:** Toteuta paneeli suunnitelman luonnoksen mukaan: laskurit (`Maalaukset 5/12`), puuttuvat harmaina, tarrapaikan valinta, tyhjä valinta "Ei tarraa", torven valinta soittaa sen, "Aja". Kun kaikki on löydetty: "Kaikki palkinnot löydetty!". Painikkeet vähintään 56 px.
- [ ] **Step 6:** Selaintesti (Playwright, ei commitoida): avaa ja sulje talli golden-, night- ja winter-tiloissa; Enter tallissa ei vaihda vaihetta; sulkemisen jälkeen `getStats()` ja kuvakaappaus vastaavat tilannetta ennen avaamista.
- [ ] **Step 7:** Aja yksikkötestit. Odotus: PASS. Commit `Garage view with paints, stickers and horns`.

### Task 6: Paketit maalissa

**Files:** Modify `main.ts`, `HUD.ts`, `DriftHUD.ts`, `GarageHUD.ts`, `style.css`.

**Interfaces:**
- Consumes: `packagesFor`, `awardPackages`, `seedFromKidsCup`, `openPackage`, `applyPrize`, `openGarage`.
- Produces: `HUD.setFinishPackages(count: number): void`, `DriftHUD.setFinishPackages(count: number): void` (painike "Avaa paketti", piilossa kun 0), `DriftHudCallbacks.onOpenGarage: () => void`.

- [ ] **Step 1:** Myönnä paketit kohdassa `lapTracker.finished && racePhase === 'racing'` (`rivals` = aktiiviset vastustajat, yksin ajettaessa 0) ja `endDriftSession`issa vain, kun haaste on ajettu loppuun ja vaihe oli `racing`. Tallenna heti. Käynnistyksessä kutsu `seedFromKidsCup` kerran.
- [ ] **Step 2:** Näytä painike tulosnäkymissä. Kids Cupin tason 5 voiton jälkeen se näkyy vasta `endCeremony`n avaamassa tulosnäkymässä.
- [ ] **Step 3:** Paketin avaus tallissa: animaatio 1.2 s, `playFanfare`a lyhyempi ääni, palkinto isona, "Laita autoon" ja "Avaa seuraava". Palkinto tallennetaan ennen animaatiota. "Avaa" on pois käytöstä animaation ajan.
- [ ] **Step 4:** Selaintesti: aja kisa maaliin `setAutopilot` + `fastForward` -> paketteja 1 tai voitosta 2; lataa sivu uudelleen -> sama määrä; kaksi klikkausta samassa ruudunpäivityksessä -> paketteja yksi vähemmän ja palkintoja yksi enemmän; Esc kesken animaation -> palkinto on tallissa; Esc kesken kisan -> ei pakettia; vapaa drifti -> ei pakettia; tason 5 voitto -> painike vasta seremonian jälkeen.
- [ ] **Step 5:** Commit `Surprise packages at the finish`.

### Task 7: Kokonaistarkistus ja pull request

- [ ] **Step 1:** Selaintesti koko polulle: maali, paketti, "Laita autoon", uusi kisa, uudelleenlataus. Auton väri, tarrat ja torvi säilyvät. Konsolissa ei ole virheitä.
- [ ] **Step 2:** Kuvakaappaukset: 10 tarraa × 3 paikkaa, 12 maalausta, auto päivällä, yöllä ja lumella, vastustajat ja haamuauto ilman tarroja. Katso jokainen ja korjaa venyneet, peilautuneet tai välkkyvät tarrat.
- [ ] **Step 3:** Vertaa piirtokutsuja (`getStats`) ilman tarroja ja kolmella tarrapaikalla: ero enintään 4.
- [ ] **Step 4:** `npm test` ja `npm run build`. Odotus: molemmat läpi.
- [ ] **Step 5:** Työnnä haara, avaa pull request ja liitä kuvat. Timo tarkistaa sujuvuuden ja torvien äänet omalla koneellaan ennen yhdistämistä.
