# SMO-Renderer
## Kingdom lighting

The **Kingdom** picker (Lighting section) lights Mario the way each kingdom's home stage does in the game:
the preset's sun (`DirectionalLight`), the `Player` light map and sphere map from `LightMapList`,
the stage's captured cube map (`ObjectData/CubeMap<Stage>.szs`) and the preset's tone curve (`HdrCompose`).
**Background** shows the kingdom's cube map, its sky-only capture, or the usual viewer colour.

The page reads small files from `kingdoms/`. Build them from a RomFS dump:

    node tools/kingdoms.mjs <path to romfs> kingdoms

(about 11 MB: 17 kingdoms, 31 lighting variants such as Sand day/night or Metro night/rain/festival).
Without the folder the picker stays hidden.

Taken straight from the game's shaders (`ShaderData`): the light map math (`alLightMap`), the tone curves
(`alHdrCompose`), the cube map HDR encoding (`alHdrUtil`). Not in the shader files, so estimated:
the HDR decode constants (`K_HDR_POWER`, `K_DYN_RANGE`, fitted from the encoder's 0.25 steps) and how
Mario's material mixes the maps (that part is compiled into `alRenderMaterial.bfsha`). The
"Kingdom light" sliders under *Light controls* scale the three parts.
