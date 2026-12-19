// Kingdom lighting extractor.
// usage: node tools/kingdoms.mjs <romfs folder> [out folder = kingdoms]
//
// For every kingdom's home stage it follows the same chain the game does for Mario:
//   StageData/<Stage>Design.szs  GraphicsArea.byml  (DefaultArea, per scenario) -> PresetName + CubeMapUnitName
//   SystemData/GraphicsPreset.szs <Preset>.byml     -> DirectionalLight (sun), HdrCompose (tone curve),
//                                                      MaterialLight category "Player" -> MapName / SphereMapName
//   SystemData/LightMapList.szs   <MapName>.byml    -> the lights the game bakes into Mario's light map
//   ObjectData/CubeMap<Stage>.szs                   -> the stage's captured cube map (<Unit>_<Scenario>)
// and writes small files the page loads:
//   <out>/index.json             list of kingdoms and their lighting variants
//   <out>/<id>.json              one variant: sun, tone curve, player light map + sphere map lights
//   <out>/cube/<Stage>_<tex>.bc3 the cube map: BC3 blocks, row-major, mip 0..5, faces +X -X +Y -Y +Z -Z per mip
//                                 (rgb = colour / head, a = HDR head code: head = a^HDR_POWER * DYNAMIC_RANGE)
import fs from 'fs';
import path from 'path';
import { yaz0, sarc } from '../szs.js';
import { parseByml } from '../byml.js';
import { parseBntx } from '../bntx.js';

const romfs = process.argv[2];
const out = process.argv[3] || 'kingdoms';
if (!romfs) { console.error('usage: node tools/kingdoms.mjs <romfs folder> [out folder]'); process.exit(1); }

const CUBE_MIPS = 6; // the game reads mip 5 * roughness, so roughness 0..1 = mips 0..5

const KINGDOMS = [
  ['Cap', 'Cap Kingdom'], ['Waterfall', 'Cascade Kingdom'], ['Sand', 'Sand Kingdom'], ['Lake', 'Lake Kingdom'],
  ['Forest', 'Wooded Kingdom'], ['Cloud', 'Cloud Kingdom'], ['Clash', 'Lost Kingdom'], ['City', 'Metro Kingdom'],
  ['Snow', 'Snow Kingdom'], ['Sea', 'Seaside Kingdom'], ['Lava', 'Luncheon Kingdom'], ['BossRaid', 'Ruined Kingdom'],
  ['Sky', "Bowser's Kingdom"], ['Moon', 'Moon Kingdom'], ['Peach', 'Mushroom Kingdom'],
  ['Special1', 'Dark Side'], ['Special2', 'Darker Side'],
];

// preset name keywords -> a readable variant label
const WORDS = [
  ['クリア後', 'post-game'], ['噴火前', 'before eruption'], ['噴火最中', 'erupting'], ['花咲き後', 'flowers in bloom'],
  ['セレモニーライブ', 'festival'], ['明るめ', 'bright'], ['満月', 'full moon'], ['夕焼け', 'sunset'], ['逆光', 'backlit'],
  ['濃霧', 'fog'], ['雨', 'rain'], ['曇り', 'cloudy'], ['青空', 'clear sky'], ['夜', 'night'], ['昼', 'day'],
];
const label = preset => { const w = []; let s = preset; for (const [jp, en] of WORDS) if (s.includes(jp)) { w.push(en); s = s.split(jp).join(''); } return w.join(', ') || 'default'; };

const loadSzs = rel => {
  const b = new Uint8Array(fs.readFileSync(path.join(romfs, rel)));
  const files = sarc(b[0] === 0x59 ? yaz0(b) : b), o = {};
  for (const [k, v] of Object.entries(files)) o[Buffer.from(k, 'latin1').toString('utf8')] = v; // SARC names are UTF-8 (Japanese preset names)
  return o;
};
const P = loadSzs('SystemData/GraphicsPreset.szs');
const LM = loadSzs('SystemData/LightMapList.szs');

const rad = d => d * Math.PI / 180;
function lightMap(name, quiet) {
  if (!name) return null;
  const f = LM[name + '.byml'];
  if (!f) { if (!quiet) console.warn('  light map missing:', name); return null; }
  const a = parseByml(f).LightArray, h = a[0];
  return {
    name,
    base: [rad(h.BaseAngle?.X || 0), rad(h.BaseAngle?.Y || 0)],
    rim: { color: [h.RimColor.R, h.RimColor.G, h.RimColor.B], pow: h.RimPow, width: h.RimWidth },
    lights: a.slice(1).filter(l => l.IsEnable && l.LightIntencity > 0).map(l => ({
      az: rad(l.LightAngle.X), el: rad(l.LightAngle.Y),
      color: [l.LightColor.R, l.LightColor.G, l.LightColor.B].map(c => +(c * l.LightIntencity).toFixed(5)),
      scale: rad(l.LightScale), // half-vector rotation (LightScale in degrees)
      damp: l.LightDampPow,
    })),
  };
}

function cubeFile(stage, texName) {
  const fres = Object.values(loadSzs('ObjectData/CubeMap' + stage + '.szs'))[0];
  const bi = Buffer.from(fres).indexOf('BNTX');
  const tex = parseBntx(fres.subarray(bi)).find(t => t.name === texName);
  if (!tex) return null;
  if (tex.format !== 0x1c01 || tex.arrayCount !== 6) throw new Error(`${stage} ${texName}: expected a BC3 cube, got format 0x${tex.format.toString(16)} x${tex.arrayCount}`);
  const parts = [];
  for (let m = 0; m < CUBE_MIPS; m++) for (let f = 0; f < 6; f++) parts.push(tex.linear(m, f));
  const file = `cube/${stage}_${texName.replace(/_$/, '')}.bc3`;
  fs.mkdirSync(path.join(out, 'cube'), { recursive: true });
  fs.writeFileSync(path.join(out, file), Buffer.concat(parts));
  return { file, size: tex.width, mips: CUBE_MIPS };
}

const index = [];
for (const [w, en] of KINGDOMS) {
  const stage = w + 'WorldHomeStage';
  let areas;
  try { areas = parseByml(loadSzs('StageData/' + stage + 'Design.szs')['GraphicsArea.byml']).GraphicsAreaParamArray; }
  catch (e) { console.warn(stage, 'skipped:', e.message); continue; }
  const defs = areas.filter(a => a.AreaName === 'DefaultArea' && a.PresetName);
  defs.sort((a, b) => (+(a.SuffixName.replace('Scenario', '')) || 1) - (+(b.SuffixName.replace('Scenario', '')) || 1));
  const seen = new Map(), variants = [];
  for (const d of defs) {
    const scen = +(d.SuffixName.replace('Scenario', '')) || 1;
    const key = d.PresetName + '|' + d.CubeMapUnitName;
    if (seen.has(key)) { seen.get(key).scenarios.push(scen); continue; }
    const preset = P[d.PresetName + '.byml'];
    if (!preset) { console.warn(' ', stage, 'preset missing:', d.PresetName); continue; }
    const y = parseByml(preset);
    const cat = n => y.MaterialLight.MaterialLightCategory.find(c => c.CategoryName === n) || {};
    const player = cat('Player'), metal = cat('MarioMetal');
    // cube texture: <Unit>_<Suffix>; when that scenario has no own capture, the unit's default one
    let cube = cubeFile(stage, d.CubeMapUnitName + '_' + d.SuffixName) || cubeFile(stage, d.CubeMapUnitName + '_');
    const sky = cubeFile(stage, 'SkyOnly_' + d.SuffixName) || cubeFile(stage, 'SkyOnly_');
    if (!cube) { console.warn(' ', stage, 'no cube map for', d.CubeMapUnitName, d.SuffixName); cube = sky; }
    const id = `${w}${variants.length ? '-' + (variants.length + 1) : ''}`;
    const h = y.HdrCompose, dl = y.DirectionalLight;
    const v = {
      id, stage, kingdom: en, label: label(d.PresetName), preset: d.PresetName, scenarios: [scen],
      sun: { color: [dl.Color.R, dl.Color.G, dl.Color.B], az: dl.DirectionParam.X, el: dl.DirectionParam.Y },
      hdr: {
        type: h.ToneMapType, exposure: h.Exposure, powBase: [h.ToneMapPowerBase.X, h.ToneMapPowerBase.Y, h.ToneMapPowerBase.Z],
        black: h.BlackPoint, white: h.WhitePoint, crossOver: h.CrossOver, toe: h.Toe, shoulder: h.Sholuder,
        shoulderStrength: h.ShoulderStrength, linearStrength: h.LinearStrength, linearAngle: h.LinearAngle,
        toeStrength: h.ToeStrength, toeNumerator: h.ToeNumerator, toeDenominator: h.ToeDenominator,
      },
      player: lightMap(player.MapName), sphere: lightMap(player.SphereMapName), metal: lightMap(metal.MapName),
      // every material light category (scenery materials pick one through their actor's InitMaterialLight.byml)
      cats: Object.fromEntries(y.MaterialLight.MaterialLightCategory.filter(c => c.CategoryName).map(c => [c.CategoryName, { map: lightMap(c.MapName, true), sphere: lightMap(c.SphereMapName, true) }])),
      skyModel: y.Sky?.Name || null, // ObjectData/<name>.szs: the sky dome the stage draws
      cube, sky,
    };
    seen.set(key, v); variants.push(v);
  }
  for (const v of variants) fs.writeFileSync(path.join(out, v.id + '.json'), JSON.stringify(v));
  index.push({ kingdom: en, stage, variants: variants.map(v => ({ id: v.id, label: v.label, scenarios: v.scenarios })) });
  console.log(en.padEnd(18), variants.map(v => `${v.id} (${v.label}; scenario ${v.scenarios.join(',')})`).join('  '));
}
fs.writeFileSync(path.join(out, 'index.json'), JSON.stringify(index, null, 1));
