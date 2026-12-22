# Oma autotalli: suunnitelma

Päiväys: 22.12.2026. Tila: odottaa Timon hyväksyntää.
Merkintä **(ehdotus)** tarkoittaa kohtaa, jota Timo ei ole vielä nähnyt.

## Tarkoitus

Lapsi saa maalissa yllätyspaketin ja koristelee palkinnoilla oman autonsa. Näin hänellä on syy palata
Kids Cupiin, kisoihin ja Drift Academyyn myös silloin, kun kaikki tasot on jo voitettu.
(Syy on Clauden tulkinta, jota Timo ei ole korjannut.)

## Tavoitteet

- Jokainen maaliin ajettu ajo tuo lapselle jotain uutta, myös häviö.
- Lapsi näkee oman autonsa läheltä ja tunnistaa sen radalla.
- Koristelu onnistuu ilman ohjeita: kuvat ja isot painikkeet, vähän tekstiä.

## Rajaukset

- Tarroja ei voi sijoittaa vapaasti eikä niiden kokoa muuttaa.
- Vastustajien autoihin ei tule tarroja, erikoispintoja eikä torvia.
- Tallissa on yksi auto ja yksi tallennus. Pelaajaprofiileja ei tehdä.

Epäonnistumme, jos paketti tuottaa pettymyksen, palkinto tekee autosta nopeamman, jotain voi ostaa tai
peli alkaa nykiä.

## Paketit

| Suoritus | Paketteja |
|---|---|
| Kisa ajettu maaliin | 1 |
| Kisan voitto | 2 |
| Drift Academyn haaste ajettu loppuun | 1 |
| Drift-haaste kolmella tähdellä (ehdotus: vastaa voittoa) | 2 |
| Kolmen kierroksen ajo yksin maaliin (ehdotus: lasketaan kisaksi) | 1 |
| Kesken jätetty ajo tai vapaa driftiharjoittelu | 0 |

- Drift-haasteesta pitää saada vähintään yksi piste, jotta paikallaan seisominen ei tuota pakettia (ehdotus).
- Jokaisesta jo voitetusta Kids Cup -tasosta saa yhden paketin, kun talli otetaan käyttöön: enintään 5, vain kerran.
- Palkinto arvotaan avaushetkellä puuttuvien palkintojen joukosta. Kaikilla on sama todennäköisyys,
  eikä sama palkinto tule kahdesti.
- Avaamaton paketti säilyy. Kun kaikki 24 on löydetty, paketteja ei enää tule ja talli kertoo sen iloisesti (ehdotus).

## Palkinnot (24)

Nimet ja aiheet ovat ehdotuksia.

- **8 maalausta:** kulta, pinkki, turkoosi, limenvihreä, violetti, mattamusta, helmenvalkoinen ja väriä vaihtava revontuli.
- **10 tarraa:** salama, tähti, liekit, kilparaidat, sydän, lumihiutale, poro, hai, lohikäärme ja numero 7.
- **6 torvea:** ankka, laiva, juna, klovni, lehmä ja robotti.

Nykyiset neljä väriä ovat aina käytössä, joten maalauksia on yhteensä 12.

## Mitä lapsi näkee

**Maalissa:** tulosnäkymässä on paketti ja painike "Avaa paketti". Kids Cupin viimeisen voiton jälkeen paketit
tarjotaan vasta palkintoajon ja palkintojenjaon jälkeen. Lapsi voi myös ajaa heti uudestaan ja avata paketin myöhemmin.

**Avaus:** paketti aukeaa tallissa auton vieressä lyhyen animaation ja äänen kera. Palkinto näkyy isona.
Painikkeet: "Laita autoon" ja, jos paketteja on lisää, "Avaa seuraava". Uusi tarra menee konepeltiin,
josta sen voi siirtää (ehdotus).

**Talli:** avataan aloitusvalikosta, jossa näkyy myös avaamattomien pakettien määrä.

```
+------------------ OMA AUTOTALLI ------------------+
|                                                   |
|             [ oma auto pyörii tässä ]             |
|                                                   |
|  Maalaukset 5/12    Tarrat 3/10      Torvet 1/6   |
|  [pun] [kulta] [?]  [salama] [?]     [ankka] [?]  |
|                                                   |
|  Tarran paikka: [ovet] [konepelti] [katto]        |
|                                                   |
|  Paketteja avaamatta: 1   [ AVAA ]     [ AJA ]    |
+---------------------------------------------------+
```

- Valinta näkyy autossa heti. Torven valinta soittaa sen.
- Tarrapaikkoja on kolme: ovet (molemmat puolet yhdessä), konepelti ja katto. Kussakin on yksi tarra tai ei mitään,
  ja samaa tarraa voi käyttää useassa paikassa.
- Puuttuvat palkinnot näkyvät harmaina.
- "Aja" vie aloitusvalikkoon, jossa valitaan ajo (ehdotus). Esc ja ratin Back tekevät saman.
- Tallin tekstit ovat suomeksi, kuten hyväksytyssä luonnoksessa. Muu peli pysyy englanninkielisenä (ehdotus).

**Ajossa:** torvi soi näppäimestä F ja ratin RB-painikkeesta. RB on nyt yksi kolmesta käsijarrupainikkeesta; A ja B jäävät
käsijarruksi (ehdotus). Ennen ensimmäistä torvea painike ei tee mitään. Mykistys koskee myös torvea.

## Toteutustavat, joita harkittiin

1. **Oma talli ja valmiit tarrapaikat. Timo valitsi tämän.** Tulos näkyy heti ja tarra osuu siististi paikalleen.
   Tarraa ei voi siirtää mihin tahansa.
2. **Osio aloitusvalikossa.** Pienin työ, mutta auto jää valikon taakse ja pitkä valikko pitenee.
3. **Oma talli ja vapaa sijoittelu.** Eniten luovuutta, mutta suurin työ, vaatii hiiren ja tarra voi venyä kaarevissa kohdissa.

## Rakentajalle

Nämä ovat Clauden teknisiä valintoja.

- **Säännöt ja tallennus:** uusi puhdas moduuli `src/game/Garage.ts` (palkinnot, paketit, arvonta, valinnat, jäsennys).
  Satunnaisluku annetaan parametrina, jotta testit ovat toistettavia. localStorage-avain on `oulu_garage`; viallinen data
  palautuu tyhjään talliin samalla tavalla kuin `parseKidsProgress`. Tallenne muistaa, onko aiempien voittojen paketit annettu.
- **Pakettien myöntäminen:** `main.ts`: maaliintulo (`lapTracker.finished`) ja `endDriftSession`. Vain kerran ajoa kohden.
- **Talli:** uusi `racePhase`-arvo `garage`. Pikanäppäimet Enter, V, P, C, G ja R sekä ratin Start ja A eivät saa käynnistää
  ajoa tai muuttaa asetuksia tallissa. Valaistus on sama päivällä, yöllä ja talvella. Poistuttaessa auto, kamera ja sää palautuvat.
- **Maalaukset:** `setPaintColor` laajenee väristä pinnan ominaisuuksiin, ja vaihto takaisin palauttaa tehdasvärin pinnan.
  HUDin nykyiset väripisteet ja talli käyttävät samaa tallennettua valintaa. `pickOpponentPaints` pitää saada riittävästi
  erottuvia värejä viidelle vastustajalle jokaisella uudella maalauksella.
- **Tarrat:** korin malleissa ei ole UV-koordinaatteja, joten tarrat heijastetaan koriin `DecalGeometry`-tekniikalla ja
  kiinnitetään `bodyGroup`iin. Kuvat piirretään itse canvasiin. Ovien kuvat eivät saa näkyä peilikuvina.
  Vastustajat ja haamuauto kloonataan pelaajan autosta, joten tarrat lisätään vasta kloonauksen jälkeen.
- **Torvet:** syntetisoidaan WebAudiolla `EngineAudio`ssa kuten nykyinen fanfaari. Uusia äänitiedostoja ei tarvita.
- **Suorituskyky:** tarrat luodaan vain valinnan muuttuessa, ja ne lisäävät enintään 4 piirtokutsua (molemmat ovet, konepelti, katto).

### Valmis, kun

- Yksikkötestit kattavat pakettimäärät, arvonnan ilman kaksoiskappaleita, loppuun kerätyn tallin, aiempien voittojen
  paketit vain kerran, viallisen tallenteen, tarrapaikat ja vastustajien erottuvat värit.
- Selaintesti ajaa polun maali, paketti, talli, uusi kisa ja sivun uudelleenlataus. Auton ulkonäkö säilyy.
- Kuvakaappauksista tarkistetaan jokainen tarra jokaisessa paikassa sekä auto päivällä, yöllä ja lumella.
- Nykyiset testit ja build menevät läpi. Timo tarkistaa sujuvuuden omalla koneellaan.

### Rakentajan päätettävissä

Tallin ulkoasu pelin nykyisessä tyylissä, animaation kesto, tarrojen piirrostyyli, tarkat värisävyt ja torvien soundi.
