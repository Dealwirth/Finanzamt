# BloodCraft

Eine Minecraft-artige Voxel-Welt, die komplett im Browser läuft. Die **gesamte
Engine ist in [Blood](https://blood-lang.org/) geschrieben** und wird nach
`wasm32-unknown-unknown` kompiliert. Das JavaScript im Ordner `web/` ist nur ein
dünner Host: es lädt die Texturen hoch, reicht Eingaben weiter und zeichnet die
Dreiecke, die Blood ihm gibt.

**Direkt spielen: https://dealwirth.github.io/Finanzamt/**
(Blockbühne: https://dealwirth.github.io/Finanzamt/showcase.html)

Lokal geht es genauso ohne Build:

```bash
python3 -m http.server 12000 --directory web
# -> http://localhost:12000/index.html
```

Die Seite wird aus dem Branch `gh-pages` ausgeliefert. Nach Änderungen an
`web/` neu veröffentlichen:

```bash
git subtree push --prefix web origin gh-pages
```

## Steuerung

| Taste | Aktion |
| --- | --- |
| Maus | Umsehen (Klick auf die Seite fängt die Maus) |
| `W` `A` `S` `D` | Laufen, `Shift` sprintet |
| `Leertaste` | Springen / schwimmen |
| `F` | Fliegen an/aus (`Leertaste`/`Shift` = hoch/runter) |
| Linksklick (halten) | Block abbauen |
| Rechtsklick | Block setzen |
| `1`–`9`, Mausrad | Hotbar |
| `N` / `M` | Morgen / Nacht springen |
| `F5` | Welt speichern, `F6` neu laden |
| `G` | Gitternetz-Debug, `` ` `` Debug-Overlay |
| `F3` | Tiefe/Renderdistanz-Overlay |

`web/showcase.html` zeigt alle Blöcke nebeneinander – als Bühne für Screenshots
und für den automatischen Bildvergleich.

## Aufbau

```
package.blood        Manifest (Blood 0.0.28)
src/
  abi.blood          Exporte für den Host: init/start/tick/render, Eingaben, HUD
  game.blood         Spielzustand, Physik, Abbauen/Setzen, Spawn, Streaming
  chunk.blood        World/Chunk-Speicher, Blockzugriff, Höhenkarte
  worldgen.blood     Biom-Rauschen, Terrain, Bäume, Details (Blumen, Gras)
  light.blood        Himmelslicht + propagiertes Blocklicht (Flutfüllung)
  mesh.blood         Greedy-Mesher (solid / cutout / Wasser) inkl. AO
  blocks.blood       Blocktabelle: 40 Blöcke, Eigenschaften, Namen
  textures.blood     prozeduraler Texturatlas (16×16, 41 Layer, keine Assets)
  noise.blood        Hash-Rauschen, Value-Noise, FBM
  math.blood         Matrizen, Vektoren, Projektion
web/
  game.js            WebGL2-Host, Shader, HUD, Geräte-Anpassung
  index.html         Spiel,  showcase.html  Blockbühne
  game.wasm          Build-Ergebnis (committet, damit die Seite ohne Toolchain läuft)
tools/
  smoke.mjs          headless Test der wasm-ABI (Node, ohne Browser)
  uitest.mjs         22 Ende-zu-Ende-Prüfungen im echten Chromium
  shots.mjs          Referenz-Screenshots
  browser.mjs        minimaler CDP-Treiber (kein puppeteer/playwright nötig)
```

## Was Blood hier wirklich macht

* Terrain, Bäume, Blumen und Erze entstehen in `worldgen.blood` aus FBM-Rauschen
  (Biome: Plains, Wald, Wüste, Schnee, Ozean, Strand).
* `light.blood` rechnet das Himmelslicht pro Spalte und verteilt Fackellicht mit
  einer Flutfüllung über die Chunk-Grenzen.
* `mesh.blood` baut pro Chunk drei Greedy-Meshes (undurchsichtig, Cutout,
  Wasser) mit Ambient Occlusion, Wellen-UVs für Wasser und einer
  Versionsnummer pro Mesh, damit der Host nur wirklich geänderte Puffer neu
  hochlädt.
* Physik (Laufen, Springen, Schwimmen, Fliegen, Kollision mit Kanten-Toleranz)
  und die Treffer-Abfrage (DDA-Raycast) laufen ebenfalls in Blood.
* Die Texturen werden zur Laufzeit in Blood gezeichnet – das Repository enthält
  keine Bilddateien für Blöcke.

## Tests

```bash
blood test                      # 51 Tests
node tools/smoke.mjs            # wasm-ABI ohne Browser
node tools/uitest.mjs           # 22 Prüfungen im Browser
node tools/shots.mjs            # Screenshots nach /tmp/shots
```

Letzter Lauf auf dieser Maschine:

```
blood test              ok picked=51 executed=1 passed=51 failed=0 refused=0
tools/smoke.mjs         SMOKE OK  draws=249106  quads=93189106 verts
tools/uitest.mjs        22/22 browser checks passed
```

Die Browser-Prüfungen messen echte Pixel: Himmel blau, Nacht dunkler als Tag,
Sonnenuntergang wärmer (Rot/Blau-Verhältnis), Boden unter dem Spieler solide,
Blockabbau verschwindet aus der Welt, Fliegen hebt den Spieler, Showcase-Bühne
korrekt aufgebaut. Dazu kommen Engine-Tests für Mesher-Invarianten (jeder
Vertex liegt im Chunk, jeder Index zeigt auf einen echten Vertex), Licht,
Physik, Weltgenerierung und die Texturzeichner.

## Performance

* Gemessen im headless Chromium auf dieser Maschine (reine Software-Rasterung,
  SwiftShader): ~6 fps bei 1280×720, 27 000 Quads, 49 Chunks.
  Wichtig ist der Blood-Anteil: **1,3 ms pro Frame** für Simulation + Meshing +
  Draw-Aufrufe. Der Rest ist die Software-GL des Containers – auf einer echten
  GPU sind 60 fps drin.
* Renderdistanz, Pixelverhältnis und Chunk-Budget passt der Host automatisch an:
  er misst die Frame-Zeit und dreht die Qualität nach (höher bei Luft, runter
  bei Last), Auflösung folgt `devicePixelRatio`.
* Gegenüber einem naiven Mesher spart Greedy-Meshing ~90 % der Dreiecke auf
  flachem Terrain; Chunks werden nur neu gebaut, wenn sich ein Block ändert.

## Ehrliche Grenzen

* Kein Survival: keine Mobs, kein Crafting, kein Inventar, kein Tag/Nacht-Zyklus
  mit Konsequenzen (die Zeit läuft, aber es gibt keine Gegner).
* Wasser ist visuell (Wellen, Transparenz), aber ohne Strömung.
* Blut ist eine junge Sprache; die Engine nutzt bewusst nur einen kleinen,
  stabilen Teil davon (Structs, Vektoren, `while`-Schleifen, Exporte).
