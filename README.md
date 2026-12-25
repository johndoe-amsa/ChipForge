# ChipForge

Générateur paramétrique de **copeaux d'usinage / décolletage** en 3D, destiné au rendu (Blender, KeyShot).
L'application tourne entièrement dans le navigateur : aucune donnée ne quitte le poste de l'utilisateur.

- **Typologie ISO 3685** complète (8 familles, 17 variantes), classées *bon / acceptable / mauvais*, avec les raccourcis atelier (virgule, aiguille, arc, hélice courte, ruban, enchevêtré, longue hélice, rondelles imbriquées).
- **Presets Matière × Procédé** : acier, inox, titane, laiton, plastique, aluminium, cuivre, superalliage/trempé × tournage/décolletage, gorge/tronçonnage, fraisage, perçage.
- **49 paramètres** (curseurs + saisie numérique) : macro-géométrie, section, bords, profil longitudinal, micro-reliefs, bruit, couleurs de revenu.
- **Couleurs de revenu** : teintes d'oxydation (paille, or, bronze, pourpre, bleu…) variant le long du copeau, d'une face à l'autre et d'un copeau à l'autre.
- **Mode tas** : jusqu'à 1000 copeaux variés autour du preset, chute physique réaliste et déterministe, sur la grille, dans un **bac à copeaux** ou moulés en **tas pyramidal**. Le tas est calculé à la demande (bouton *Générer le tas*).
- **Aléatoire** : variation globale de tous les paramètres autour du preset, ou **plages ciblées** (ex. longueur entre 15 et 40 mm, épaisseur entre 0,08 et 0,2 mm), en copeau unique comme en tas.
- **Exports** : **GLB** (rendu, grands tas), OBJ (+ MTL et textures, archive .zip) et **STEP AP214 en B-Rep NURBS**, couleurs
  de revenu et bac compris.

---

## Utilisation

| Zone | Rôle |
|---|---|
| Barre supérieure | Preset courant (matière › procédé › forme ISO, cliquable), mode *Copeau / Tas*, **seed** (🎲 = nouveau tirage), menu *Presets* (enregistrer / ouvrir un preset personnel JSON, revenir au preset) et bouton **Exporter**. |
| Barre d'activité (à gauche) | Icônes des panneaux : **Preset** (matière, procédé, forme ISO, raccourcis atelier), **Géométrie** (macro-géométrie, section, profil), **Surface** (bords, micro-reliefs, bruit), **Couleurs** (revenu), **Aléatoire** (variation globale / ciblée, tirage, plages), **Tas**. Une pastille signale un panneau dont des paramètres diffèrent du preset (ou, pour Aléatoire, des plages actives). Cliquer l'icône active replie le volet. |
| Volet latéral | Paramètres en sections repliables, chacune avec son icône et le nombre de paramètres modifiés. Un paramètre modifié s'affiche en bleu ; ↺ (ou double-clic sur son nom) le remet à la valeur du preset ; *Réinitialiser* remet tout le panneau. |
| Centre | Vue 3D : rotation (clic gauche), panoramique (clic droit), zoom (molette). Barre d'outils : recadrer, grille, axes, filaire, damier UV, MatCap, qualité d'aperçu *Rapide / Détaillé*. |
| Exporter | Boîte de dialogue unique : format (STEP ou OBJ), options du format, nom du fichier, bac éventuel. |
| Barre d'état | Progression, puis statistiques de l'aperçu (copeaux, quads, sommets, temps de calcul, micro-reliefs, auto-intersections, pas de la grille). |

Raccourcis clavier (`?` les affiche) : `R` nouveau tirage (nouvelle chute en mode tas) · `G` générer le tas · `E` exporter · `F` recadrer · `W` filaire · `U` damier UV · `1`–`6` panneaux · `P` afficher / masquer le volet · `Échap` ferme le volet (écrans étroits).

**Seed** : toute la part aléatoire (bruit, crans, cassures, dispersion du tas, chute physique) dérive de la seed.
Mêmes réglages + même seed = exactement la même géométrie, à l'aperçu comme à l'export.

**Aperçu et export** : l'aperçu *Rapide* lisse les micro-reliefs trop fins pour sa résolution (indiqué dans les statistiques),
puis s'affine automatiquement en qualité détaillée dès que les réglages ne bougent plus.
L'export recalcule la géométrie à sa propre résolution, plus fine (*Standard / Fin / Ultra* pour l'OBJ, *Léger / Standard / Fin* pour le STEP).

## Aléatoire : variation globale et plages ciblées

Panneau **Aléatoire** (icône 🎲) :

- **Variation globale** : tous les paramètres varient autour des valeurs réglées, selon la *variabilité* (0 % = aucune).
- **Variation ciblée** : seuls les paramètres dotés d'une plage varient ; tous les autres restent exactement aux valeurs réglées.
- **Plages** : l'icône 🎲 qui apparaît sur chaque ligne de paramètre (Géométrie, Surface, Couleurs) le fait varier
  entre un minimum et un maximum en unités réelles (curseur à deux poignées ou saisie). Tirage **uniforme** dans la plage,
  entier pour les paramètres entiers. Pour une liste (côté de la bavure, bord fissuré, famille d'oxydes), on retient les
  options possibles. Dans les deux modes, un paramètre en plage suit toujours sa plage. Bornes inversées : remises dans
  l'ordre ; min = max : valeur fixe.

Sous chaque paramètre en plage :
- **Aperçu** (copeau unique) : le copeau est montré en transparence, par-dessus le copeau affiché, au **minimum**
  (bleu) **ou** au **maximum** (orange) de la plage — un seul à la fois, pour rester lisible. L'extrême montré suit la
  dernière poignée (ou le dernier champ) touché et se met à jour en direct ; la légende dans la vue permet aussi de
  basculer *min / max* (× pour la masquer). Activé d'office à la création d'une plage.
- **Tirer** : nouveau tirage de **ce seul paramètre** dans sa plage ; tous les autres réglages restent tels quels
  (en mode tas, le tas est régénéré). Pour tout tirer, `R` ou le panneau Aléatoire.

Les curseurs s'adaptent aux valeurs : une valeur saisie au-delà des bornes par défaut (ex. torsion à 700 °/mm, saisie
possible jusqu'à ±720) élargit le curseur, et une plage étroite ou hors des bornes resserre le curseur autour d'elle,
pour que les deux poignées restent distinctes. Les bornes du curseur sont alors affichées sous celui-ci.

**Copeau unique** : un preset s'affiche d'abord tel quel ; `R` / 🎲 tire un copeau selon ces réglages. La valeur tirée
s'affiche sous chaque paramètre en plage (« tiré : 34,1 mm ») avec un bouton **Figer** (elle devient la valeur fixe, la
plage est retirée). *Adopter* fait de tout le tirage les valeurs réglées ; *Valeurs réglées* revient au copeau non tiré.
**Tas** : chaque copeau est tiré ; le panneau indique, pour chaque plage, les valeurs extrêmes obtenues dans le lot.

Les plages sont conservées quand on change de preset ; *Réinitialiser* et *Revenir au preset* ne remettent que les
valeurs. Elles sont enregistrées dans les presets personnels (format v2 ; les fichiers v1 restent lisibles, leur
variabilité du tas devient la variabilité globale). Chaque paramètre en plage a son propre flux aléatoire, dérivé de la
seed : ajouter ou retirer une plage ne change pas le tirage des autres, et mêmes réglages + même seed = même géométrie.

## Géométrie

Chaque copeau est un **solide fermé et étanche** obtenu par balayage d'une section le long d'une fibre :

- **Fibre** : intégrée à partir de sa courbure et de sa torsion (vecteur de Darboux). Une hélice de rayon R et de pas p a
  une courbure κ = R/(R²+c²) et une torsion τ = c/(R²+c²), avec c = p/2π. Avec la croissance du rayon, le bruit et un confinement,
  le même modèle produit spirales, hélices coniques, rubans, arcs liés et pelotes enchevêtrées.
- **Section** : 4 zones nommées — `face_coupe` (convexe, frottée sur l'outil), `face_libre` (concave, lamellaire), deux `flancs` —
  avec trapèze, cambrure en arc ou en V, amincissement des bords, arrondi d'arête, bavures et craquelures.
- **Bords déchirés** : beaucoup de petites amorces et quelques déchirures franches, dissymétriques et groupées ; lèvres
  étirées, amincies et soulevées ; languettes au bout des lamelles. Une entaille reste au bord, elle ne déforme pas la largeur.
- **Micro-reliefs** : lamelles de cisaillement (bourrelets de hauteur et de tracé irréguliers, séparés par des sillons vifs,
  moins hautes là où le copeau est mince) sur la face libre ; face de coupe laminée, avec des stries continues dans le sens
  de l'écoulement ; ondulation, segmentation en dents de scie, bruit de surface.
- **Extrémités** (`extremites`) : ruptures ductiles (contour déchiqueté, plan de cisaillement incliné, striction, surface
  grenue) fermées par des carreaux de Coons.
- **Éviter les auto-intersections** (option, active par défaut) : aucune portion du copeau ne traverse une autre, y compris
  dans les pelotes enchevêtrées.
  1. *Pendant la croissance*, la pointe anticipe sa trajectoire et glisse sur les portions déjà formées ; pour les hélices,
     le tube entier contourne ses passages précédents. La flexion reste bornée (aucune pliure de la section).
  2. *Relaxation finale* des contacts restants : déplacement lisse (B-spline) de la fibre, quasi inextensible, à courbure
     ajoutée bornée, jusqu'à ce qu'aucun pavé englobant les sections réellement maillées n'en recouvre un autre.
  Le résultat est contrôlé dans l'aperçu (statistique « Auto-intersections ») et, dans les tests, par une vérification
  indépendante sur le maillage final (aucun sommet d'une portion à l'intérieur d'une autre, aucune pliure ajoutée).

- **Couleurs de revenu** (section du même nom) : un copeau échauffé par la coupe se couvre d'une fine couche d'oxyde dont
  la couleur dépend de la température atteinte. Nuanciers par famille d'oxydes (aciers / inox / superalliages, titane,
  cuivre, laiton, aluminium), choisie par le preset de matière. La teinte varie lentement le long de la fibre, la face de
  coupe (frottée sur l'outil) est en avance sur la face libre, et les faces de rupture, cassées à froid, restent presque
  nues. En mode tas, chaque copeau a sa propre teinte. Le preset *Superalliage / trempé* est bleui par défaut (tournage
  dur à sec) ; pour les autres matières, monter « Teinte de revenu » au-dessus de 0.

## Mode tas, bac à copeaux et pyramide

**Génération à la demande** : en mode tas, modifier un réglage (paramètres du copeau, preset, seed, nombre, réceptacle…)
ne relance pas le calcul, qui peut être long pour un grand lot. Le tas affiché est signalé comme périmé et le bouton
*Générer le tas* (panneau *Tas*, rappelé sous la vue 3D quand le panneau est fermé, touche `G`) le recalcule. *Nouvelle chute* (ou 🎲 / `R`)
tire une nouvelle seed et relance aussitôt. L'export est refusé tant que le tas affiché ne correspond pas aux réglages.
En copeau unique, l'aperçu reste instantané.

**Modèles différents** (30 par défaut) : un grand tas est fait de quelques dizaines de modèles, tirés selon les réglages
d'aléatoire, qui reviennent à tour de rôle ; chaque copie tombe dans sa propre position. Les modèles ne sont calculés,
affichés et (en GLB et en STEP) écrits qu'une fois : la génération est bien plus rapide et chaque modèle peut garder ses
micro-reliefs. Un nombre de modèles égal au nombre de copeaux redonne un tas sans aucune répétition.

**Simulation *Rapide* / *Précise*** (réglage du tas) :
- *Rapide* (défaut) : au-delà de 120 copeaux, les pavés de collision de chaque copeau sont regroupés par 2 (jusqu'à 400)
  puis par 3 (enveloppe un peu plus large, contacts beaucoup moins nombreux) ; le tas est jugé immobile quand 98 % des
  copeaux le sont et qu'aucun n'est plus en chute ; la pyramide est démoulée vite, avec un fort amortissement.
- *Précise* : pavés d'origine quel que soit le lot, plus d'itérations du solveur, détection continue des collisions
  même sans parois, attente de l'immobilité de tous les copeaux, tassement plus long et non amorti de la pyramide.

Dans les deux cas, la simulation ne s'arrête jamais tant qu'un copeau tombe encore : les durées des étapes (chute,
remplissage de la trémie, tassement, démoulage) sont des prévisions, prolongées automatiquement pour un grand lot dont
la colonne de chute est haute, jusqu'à 3 fois la durée prévue. La physique tourne dans son propre worker : l'interface
reste fluide pendant la chute, et un affichage lent ne la retarde pas.

Les copeaux tombent en monticule sur la grille ou, avec *Réceptacle : Dans un bac*, dans un bac rectangulaire ouvert
(fond + 4 parois). Ses dimensions intérieures sont automatiques (taille et nombre de copeaux) ou saisies en mm.
*Exporter le bac* l'ajoute aux fichiers (objet / pièce `bac`, à sa place sous le tas).

Avec *Réceptacle : En pyramide*, les copeaux forment un tas pyramidal à base carrée, de pente réglable (15 à 65°).
Des copeaux simplement versés s'étalent (pente d'éboulement faible) ; le tas est donc **moulé comme un pâté de sable** :
les copeaux remplissent une trémie pyramidale invisible (moule tête en bas), où ils se tassent ; le contenu est
retourné d'un demi-tour (rotation : les copeaux gardent leur sens d'enroulement), se tasse contre le moule à l'endroit,
puis le moule est retiré et les bords s'affaissent un peu. La taille de la pyramide découle du volume des copeaux.

## Exports

| Format | Pour | Grand tas |
| --- | --- | --- |
| GLB | rendu dans Blender ou KeyShot | modèles écrits une fois, budget de détail réparti entre eux seuls |
| OBJ | retoucher la géométrie (quads) | chaque copeau est recopié : budget partagé entre tous, micro-reliefs lissés |
| STEP | CAO, KeyShot | modèles écrits une fois, copies placées dans l'assemblage |

Les exports sont calculés en parallèle, sur un worker par cœur (8 au plus, dont un laissé à l'aperçu) : un modèle, une part
d'OBJ ou une texture par tâche. Le fichier obtenu ne dépend pas du nombre de cœurs. Les textures du dernier export sont
réutilisées tant que la matière et la surface ne changent pas.

La fenêtre d'export annonce la taille prévue du fichier (GLB, OBJ) et prévient quand la résolution ne peut pas porter tous
les micro-reliefs. Quand le budget de sommets est trop court, la section cède d'abord des segments, puis le nombre
d'anneaux baisse.

### GLB (`.glb`, glTF 2.0)
- Un nœud `copeau_###` par copeau, placé sur un maillage `modele_###` partagé ; un tas est regroupé sous un nœud parent.
  Dans Blender (testé avec les versions 4.2 et 5.3), 1000 copeaux deviennent 1000 objets liés à 30 maillages.
- Triangles, normales lisses, UV et un matériau par groupe de faces, comme l'OBJ. Couleur du métal, rugosité et relief sont
  déjà branchés (images PNG incluses, relief sur 16 bits).
- **Couleurs de revenu** : dégradé complet, porté par les sommets (`COLOR_0`) et relié à la couleur de base.
- Unité **mm** (défaut, 1 unité = 1 mm, comme l'OBJ) ou **m** (taille réelle, convention du glTF). Aucune extension utilisée.

### OBJ (archive `.zip` = `.obj` + `.mtl` + textures)
- Maillage **quad** soudé, **normales lisses** (séparées aux faces de rupture), **UV** sans recouvrement :
  - *échelle réelle* (défaut) : 1 unité UV = *n* mm (5 par défaut), donc densité de texels identique sur tous les copeaux d'un tas ;
  - *0–1 par copeau* : îlots empilés (face de coupe, face libre, flancs, extrémités).
- Un objet `o copeau_###` par copeau ; 4 groupes de faces avec `usemtl face_coupe | face_libre | flancs | extremites`.
  Il suffit d'assigner un matériau par groupe dans Blender ou KeyShot.
- **Matériaux de départ** : couleur du métal, `Pm` (métal) et `Pr` (rugosité) selon la matière et le groupe de faces.
- **Textures de relief et de brillance** (option, UV à l'échelle réelle) : dossier `<nom>_textures`, trois paires d'images
  calculées à l'export, qui se raccordent sur leurs quatre côtés et couvrent chacune une unité UV :
  - `coupe_*` : stries, rayures et traînées dans le sens de l'écoulement ; `libre_*` : micro-lamelles et grain ;
    `rupture_*` (flancs et extrémités) : cupules d'arrachement ;
  - `*_relief.exr` : carte de normales (convention OpenGL) aux pentes réelles, à utiliser avec une intensité de 1 ;
    `*_rugosite.exr` : rugosité. Le format EXR est linéaire : Blender (testé avec les versions 4.2 et 5.3) branche les
    images à l'import et les lit sans réglage d'espace colorimétrique, alors qu'il lirait un PNG en sRGB ;
  - les UV de chaque copeau d'un tas sont décalées, pour que la répétition des images ne se voie pas ;
  - au-delà d'environ 10 mm par unité UV, les détails les plus fins ne tiennent plus dans les pixels et disparaissent.
- Unité **mm** (défaut) ou **m** (taille réelle à l'import Blender). Axe vertical **+Y** (import Blender par défaut).
- **Couleurs de revenu** :
  - couleurs de sommets en blocs `#MRGB` (format ZBrush, sRGB). Blender (testé avec la 4.2) les importe dans l'attribut
    **« Color »** : nœud *Color Attribute* → *Base Color*, avec *Metallic* = 1. Pour tout autre logiciel ce sont de simples
    commentaires, et les lignes `v` restent standard (x y z) ;
  - un matériau MTL par groupe de faces et par teinte (`face_coupe_fer_bleu`, …), `Kd` = couleur de la teinte en sRGB :
    une couleur par face et par copeau dans les logiciels qui ne lisent pas les couleurs de sommets.
- **Bac** (si exporté) : objet `bac`, 5 pavés (fond et parois), normales franches, UV par face, matériau `bac`.

### STEP (`.stp`) — solution retenue
Le STEP est écrit par un **exporteur maison en TypeScript, sans dépendance** (aucun WebAssembly lourd à télécharger).
Chaque copeau devient un `MANIFOLD_SOLID_BREP` de **6 faces NURBS** :

- 4 surfaces **B-spline bicubiques** le long de la fibre (face de coupe, flanc B, face libre, flanc A) ;
- 2 faces de rupture (carreaux de Coons B-spline).

Les points de la grille servent de pôles de contrôle (approximation B-spline sans dépassement).
Les surfaces voisines partagent exactement leurs pôles de bord et leurs nœuds, si bien que les arêtes
(`B_SPLINE_CURVE_WITH_KNOTS`) sont rigoureusement communes et le solide est étanche.
Un tas est écrit comme un **assemblage** : un produit par modèle, écrit une seule fois, et une occurrence nommée et placée par
copeau. Un tas de 1000 copeaux ne contient donc que la géométrie de ses modèles.
Chaque groupe de faces porte une **couleur distincte**, ce qui permet de séparer les matériaux dans KeyShot.
Avec les **couleurs de revenu**, chaque face prend la teinte moyenne de cette face du copeau (couleur sRGB par face et
par copeau, lue par les lecteurs STEP qui gèrent les couleurs, dont OpenCascade). Le **bac** exporté est une pièce `bac`
de l'assemblage (5 solides plans fermés).
Unité mm, axe vertical **Z** (convention CAO).

La validité est vérifiée automatiquement en CI : chaque fichier STEP généré est **relu par OpenCascade**
(`occt-import-js`, dépendance de test uniquement, jamais livrée au navigateur). Le test contrôle succès de lecture,
6 faces par copeau, orientation (volume positif) et écart de volume < 3 % avec le maillage, couleurs de revenu par face,
volume du bac.

> Le niveau *Fin* intègre les micro-reliefs dans les NURBS : fichiers nettement plus lourds.
> Pour le rendu, *Léger / Standard* + textures de relief dans KeyShot donnent souvent le meilleur compromis.

## Déploiement (Vercel)

1. Sur [vercel.com](https://vercel.com) : *Add New → Project → Import* le dépôt GitHub `ChipForge`.
2. Vercel lit `vercel.json` (framework Vite, `npm ci`, `npm run build`, dossier `dist`) : aucun réglage à saisir.
3. Choisir la branche de production (par défaut la branche principale du dépôt).

Le site est 100 % statique : pas de serveur, pas de variable d'environnement, pas de base de données.

## Sécurité

| Mesure | Détail |
|---|---|
| Aucune ressource tierce | Pas de CDN, de police externe, d'analytics ni de cookie. Tout est empaqueté et servi depuis le même domaine. `scripts/check-dist.mjs` fait échouer le build si une URL externe apparaît dans `dist/`. |
| En-têtes HTTP stricts | `vercel.json` (source unique : `security/headers.json`, cohérence vérifiée par les tests) : CSP `default-src 'none'`, scripts `'self'` uniquement (+ `'wasm-unsafe-eval'` pour le moteur physique), aucun `unsafe-inline` ni `unsafe-eval`, `frame-ancestors 'none'`, HSTS, `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy` (caméra, micro, géolocalisation… désactivés), COOP/COEP/CORP. Une balise CSP `<meta>` est aussi injectée au build. |
| Code défensif | Aucun `innerHTML`, `eval`, `new Function` ni script inline (vérifié par les tests). Le DOM est construit avec `textContent` uniquement. |
| Import de presets | JSON limité à 256 Ko. Seules les clés connues sont lues (protection contre la pollution de prototype), les valeurs sont bornées et les identifiants vérifiés contre les listes internes. Rien n'est exécuté. |
| Dépendances | 3 bibliothèques d'exécution (`three`, `fflate`, `@dimforge/rapier3d-simd-compat`), versions **figées** + `package-lock.json`. `.npmrc` : `ignore-scripts=true` (aucun script d'installation tiers exécuté). `npm audit` : 0 vulnérabilité. |
| CI | `.github/workflows/ci.yml` : audit, typage, tests, build et contrôle du bundle, à chaque push. Droits en lecture seule, actions GitHub figées par SHA de commit. `.github/dependabot.yml` : pas de montée de version automatique (versions figées) ; activer « Dependabot security updates » dans *Settings → Code security* pour recevoir les correctifs de sécurité. |
| Fichiers générés | OBJ, MTL et STEP sont du texte pur ; GLB et images ne contiennent que la géométrie et les matériaux. Les noms de fichiers sont assainis. Les téléchargements se font en local (Blob), sans réseau. |

## Développement

```bash
npm ci            # installation (scripts d'installation bloqués par .npmrc)
npm run dev       # serveur de développement
npm test          # tests : géométrie, OBJ, STEP relu par OpenCascade, sécurité
npm run build     # typage + build + contrôle de sécurité du bundle
npm run preview   # sert dist/ avec les mêmes en-têtes de sécurité que la production
```

Prérequis : Node.js ≥ 20. Dans le navigateur, la chute physique demande WebAssembly SIMD (toutes les versions récentes de
Chrome, Edge, Firefox et Safari) ; sans lui, le tas est simplement dispersé, avec un avertissement.

### Architecture

```
src/
  core/                 cœur pur (sans DOM), partagé par l'interface, les workers et les tests
    params.ts           paramètres, bornes, métadonnées d'interface, validation
    rng.ts, noise.ts    aléatoire déterministe et bruits (gradient / valeur)
    geometry/spine.ts   fibre : intégration courbure/torsion, errance, confinement des pelotes, évitement en croissance
    geometry/contact.ts contacts entre portions du copeau : pavés orientés (axes séparateurs), grilles spatiales
    geometry/relax.ts   relaxation finale des auto-intersections (déplacement B-spline lisse et inextensible)
    temper.ts           couleurs de revenu : nuanciers d'oxydes, champ de teinte sur le copeau
    bin.ts              bac à copeaux du mode tas (dimensions, pavés partagés physique / aperçu / export)
    pyramid.ts          tas en pyramide : dimensions selon le volume des copeaux, tirage dans le volume
    geometry/chip.ts    section, micro-reliefs, grille structurée, carreaux de Coons, collisions
    geometry/mesh.ts    maillage quad : îlots UV, normales, groupes
    presets/presets.ts  ISO 3685, matières, procédés, raccourcis, variation globale autour du preset
    random.ts           aléatoire : variation globale / ciblée, plages par paramètre, validation à l'import
    export/obj.ts       OBJ/MTL en flux, d'une traite ou par parts
    export/zip.ts       archive ZIP faite de blocs compressés séparément (ZIP64 au-delà de 4 Go)
    export/textures.ts  textures calculées de relief et de rugosité
    export/exr.ts       écriture OpenEXR (textures de l'OBJ)
    export/png.ts       écriture PNG 8 et 16 bits (textures du GLB)
    export/glb.ts       GLB (glTF 2.0) à modèles partagés
    export/step.ts      STEP AP214 B-Rep NURBS en flux
  worker/               tous les calculs lourds, hors du thread d'interface
    client.ts           accès de l'interface : maillages, export, chute physique
    pool.ts             workers de calcul : priorités, abandon des demandes périmées
    tasks.ts            tâches (maillage, texture, modèle GLB, part d'OBJ, STEP), sans état
    exporter.ts         découpage d'un export en tâches, puis assemblage du fichier
  physics/pile.ts       chute physique (Rapier, chargé à la demande)
  viewer/               Three.js : MatCaps procéduraux, grille, filaire, damier UV
  ui/                   interface : shell.ts (barres, volet, vue, clavier), panels/ (Preset, paramètres, Tas),
                        exportDialog.ts, widgets.ts, controls.ts
  app/                  orchestration (état, génération, export)
security/headers.json   politique de sécurité HTTP (source unique)
scripts/check-dist.mjs  contrôle de sécurité du bundle
tests/                  Vitest
```
