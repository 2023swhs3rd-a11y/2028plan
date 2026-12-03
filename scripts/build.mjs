#!/usr/bin/env node
// data/ 의 JSON을 검증한 뒤 src/template.html 에 넣어 단일 파일 index.html 을 만들고, 버전 기록 CHANGELOG.md 와 sitemap.xml 날짜를 만든다.
//   node scripts/build.mjs           → index.html·CHANGELOG.md 생성
//   node scripts/build.mjs --check   → 검증 + index.html 이 최신인지 확인(CI용, 파일은 쓰지 않음)
//   node scripts/build.mjs --app DIR → 앱 전용 페이지(DIR/index.html, 설치 정보·서비스 워커 등록 포함)만 생성(배포용)
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CHECK = process.argv.includes('--check');
const P = (...p) => join(ROOT, ...p);
const errors = [];
const err = (where, msg) => errors.push(`${where}: ${msg}`);

const template = readFileSync(P('src/template.html'), 'utf8');
if (template.split('/*@@DATA@@*/').length !== 2) throw new Error('src/template.html 에 /*@@DATA@@*/ 자리표시자가 정확히 1개 있어야 합니다');
if (template.split('/*@@JUDGE@@*/').length !== 2) throw new Error('src/template.html 에 /*@@JUDGE@@*/ 자리표시자가 정확히 1개 있어야 합니다');

// 허용값은 화면 코드와 같은 목록을 쓰도록 템플릿에서 읽는다
const listFrom = name => {
  const m = template.match(new RegExp(`const ${name}=\\[([^\\]]*)\\]`));
  if (!m) throw new Error(`템플릿에서 ${name} 목록을 찾지 못했습니다`);
  return m[1].split(',').map(s => s.trim().replace(/^'|'$/g, ''));
};
const TR = listFrom('TR'), GR = listFrom('GR'), CATS = listFrom('CATS');
const AUD = listFrom('AUD'), CAP = listFrom('CAP'), RQ = listFrom('RQ'), CARRY = listFrom('CARRY');
const ENUM = {
  sq: ['high', 'medium', 'low'],
  structure: ['일괄', '단계형'],
  min_flag: ['있음', '일부', '없음'],
  interview: ['있음', '일부', '없음'],
  elig: ['제한 없음', '재학생', '졸업연도 제한', '졸업생 전용', '확인 불가'],
};
const isStr = v => typeof v === 'string' && v.trim() !== '';
const isInt = v => Number.isInteger(v) && v >= 0;

// 정시 반영비율(wt): 계열별 [{g, cl(계열 구분), k·m·e·s·c·t(국·수·영·사·과·탐 고정 비율), rk:[{p, v:[순위별 비율]}], en(영어 감점·가산·최저), n}]
const WK = ['k', 'm', 'e', 's', 'c', 't'], WEN = ['감점', '가산', '최저'], WCL = ['인문', '자연', '예체능', '공통'];
// rows·rur 공통: 면접 없음인데 면접 비율·유형이 있거나, 국·수·영·사·과를 모두 반영하는데 영역 수가 5개가 아닌 행
function checkCommon(r, w) {
  if (r.interview === '없음' && (r.interview_ratio != null || r.interview_type != null)) err(w, "면접이 '없음'이면 interview_ratio·interview_type 을 두지 않습니다(일부 모집단위만 면접이면 interview='일부')");
  if (/^[FD]{5}$/.test(r.smap || '') && !['5개', '계열별'].includes(r.n_areas)) err(w, `smap=${r.smap} 는 5개 영역 반영이라 n_areas 는 '5개'(또는 '계열별')여야 합니다`);
}

function checkWt(wt, w, alt) {
  if (alt != null && alt !== true) err(w, 'wt_alt 는 true 로만 적습니다(유리한 방식 택1이 아니면 키를 두지 않음)');
  if (!Array.isArray(wt) || !wt.length) return err(w, 'wt 는 계열이 1개 이상인 배열이어야 합니다');
  if (alt && wt.length < 2) err(w, 'wt_alt 는 반영 방식(계열)이 2개 이상일 때만 둡니다');
  if (alt && wt.some(x => x.cl !== '공통')) err(w, "wt_alt 전형은 모든 방식이 지원자 전원에게 적용되므로 cl 을 모두 '공통'으로 둡니다");
  wt.forEach((x, i) => {
    const at = `${w} wt[${i}]`;
    const bad = Object.keys(x).filter(k => ![...WK, 'g', 'cl', 'rk', 'en', 'n', 'tn', 'tw'].includes(k));
    if (bad.length) err(at, `알 수 없는 키 ${bad.join(',')}`);
    if (wt.length > 1 && !isStr(x.g)) err(at, '계열이 여럿이면 g(계열 이름)가 필요합니다');
    if (wt.length > 1 && !WCL.includes(x.cl)) err(at, `계열이 여럿이면 cl(계열 구분)이 ${WCL.join('/')} 중 하나여야 합니다${x.cl == null ? '' : ` (지금 '${x.cl}')`}`);
    if (wt.length === 1 && x.cl != null && !WCL.includes(x.cl)) err(at, `cl='${x.cl}' 는 ${WCL.join('/')} 중 하나여야 합니다`);
    let sum = 0;
    for (const k of WK) if (x[k] != null) { if (!(typeof x[k] === 'number' && x[k] > 0)) err(at, `${k} 는 양수여야 합니다`); else sum += x[k] }
    if (x.rk != null) {
      if (!Array.isArray(x.rk) || !x.rk.length) err(at, 'rk 는 비어 있지 않은 배열이어야 합니다');
      else x.rk.forEach((g, j) => {
        if (!isStr(g.p)) err(at, `rk[${j}].p(대상 영역)가 비어 있습니다`);
        if (!Array.isArray(g.v) || !g.v.length || !g.v.every(v => typeof v === 'number' && v > 0)) err(at, `rk[${j}].v 는 양수 배열이어야 합니다`);
        else sum += g.v.reduce((a, b) => a + b, 0);
      });
    }
    const tam = x.t != null || (x.rk || []).some(g => g.p.includes('탐'));
    if (x.tn != null && (![1, 2].includes(x.tn) || !tam)) err(at, 'tn(탐구 반영 과목 수)은 탐구(t 또는 rk 속 탐)가 있을 때 1(통합사회·통합과학 중 상위 1) 또는 2(둘 다 같은 비율)로만 적습니다');
    if (x.tw != null && (!Array.isArray(x.tw) || x.tw.length !== 2 || x.tw.some(v => typeof v !== 'number') || x.tw[0] < x.tw[1] || x.tn != null || !tam)) err(at, 'tw(탐구 2과목 차등 비율)는 [높은 과목, 낮은 과목] 숫자 2개이고 tn 과 함께 쓰지 않습니다');
    if (!(sum > 0)) err(at, '반영 비율이 없습니다');
    if (x.en != null && !WEN.includes(x.en)) err(at, `en='${x.en}' 는 ${WEN.join('/')} 중 하나여야 합니다`);
    if (x.en != null && x.e != null) err(at, '영어 비율(e)과 영어 처리(en)를 함께 쓸 수 없습니다');
  });
}

// 교과 반영 과목(sb)·등급 환산(gv)
const SBK = ['전 과목', '상위', '일부'], SBV = ['반영', '일부', '가산', '미반영', '미기재'];
const isNum = v => typeof v === 'number' && Number.isFinite(v);
function checkSb(r, w) {
  const s = r.sb;
  if (!s) return err(w, '교과 전형에는 sb(반영 과목 구조)가 필요합니다');
  if (!SBK.includes(s.k)) err(w, `sb.k='${s.k}' 는 ${SBK.join('/')} 중 하나여야 합니다`);
  if (s.k === '상위' && !(Number.isInteger(s.n) && s.n > 0)) err(w, 'sb.k 가 상위면 sb.n(총 반영 과목 수)이 필요합니다');
  if (s.n != null && !(Number.isInteger(s.n) && s.n > 0)) err(w, `sb.n=${JSON.stringify(s.n)} 는 양의 정수여야 합니다`);
  for (const g of ['공통', '일반', '진로', '융합']) if (!SBV.includes(s.g?.[g])) err(w, `sb.g.${g}='${s.g?.[g]}' 는 ${SBV.join('/')} 중 하나여야 합니다`);
  const v = r.gv;
  if (v == null) return;
  if (!v.grade && !v.ach) err(w, 'gv 에는 grade 나 ach 가 있어야 합니다');
  if (v.grade && !(Array.isArray(v.grade) && v.grade.length === 5 && v.grade.every(isNum))) err(w, 'gv.grade 는 숫자 5개여야 합니다');
  if (v.ach && !Object.entries(v.ach).every(([k, x]) => 'ABCDE'.includes(k) && k.length === 1 && isNum(x))) err(w, 'gv.ach 는 A~E 숫자여야 합니다');
  if (v.max != null && !isNum(v.max)) err(w, 'gv.max 는 숫자여야 합니다');
}
function checkUniv(u, file) {
  for (const k of ['u', 'g', 'rg', 'fid', 'ft']) if (!isStr(u[k])) err(file, `'${k}' 는 빈 문자열이 아니어야 합니다`);
  if (!GR.includes(u.g)) err(file, `g='${u.g}' 는 ${GR.join('/')} 중 하나여야 합니다`);
  if (!ENUM.sq.includes(u.sq)) err(file, `sq='${u.sq}' 는 ${ENUM.sq.join('/')} 중 하나여야 합니다`);
  const t = u.tot || {};
  const tv = [t.susi_in, t.jeongsi_in, t.total_in];
  if (!(tv.every(v => v === null) || tv.every(isInt))) err(file, 'tot 의 susi_in·jeongsi_in·total_in 은 모두 0 이상 정수이거나 모두 null 이어야 합니다');
  else if (tv.every(isInt) && t.susi_in + t.jeongsi_in !== t.total_in) err(file, `tot: 수시 ${t.susi_in} + 정시 ${t.jeongsi_in} ≠ 합계 ${t.total_in}`);
  if (!Array.isArray(u.ch)) err(file, 'ch 는 배열이어야 합니다');
  else u.ch.forEach((c, i) => {
    if (!isStr(c.t)) err(file, `ch[${i}].t 가 비어 있습니다`);
    if (!Array.isArray(c.c) || !c.c.length) err(file, `ch[${i}].c 에 분류가 1개 이상 있어야 합니다`);
    else c.c.filter(k => !CATS.includes(k)).forEach(k => err(file, `ch[${i}] 분류 '${k}' 는 ${CATS.join('/')} 중 하나여야 합니다`));
    if (/^\S.* 2027: /.test(c.t || '')) err(file, `ch[${i}] 2027 값은 따로 항목을 두지 말고 해당 변경 항목 끝에 '(2027: …)'로 붙입니다`);
  });
  if (u.chNA !== (Array.isArray(u.ch) && u.ch.length === 0)) err(file, 'chNA 는 변경사항(ch)이 비었을 때만 true 여야 합니다');
  if (!Array.isArray(u.notes) || !u.notes.every(isStr)) err(file, 'notes 는 문자열 배열이어야 합니다');
  if (!Array.isArray(u.hu)) err(file, 'hu 는 배열이어야 합니다');
  if (!Array.isArray(u.rows) || !u.rows.length) { err(file, 'rows 에 전형이 1개 이상 있어야 합니다'); return }
  const seen = new Set();
  u.rows.forEach((r, i) => {
    const w = `${file} rows[${i}] ${r.name ?? ''}`;
    if (!isStr(r.name)) err(w, 'name 이 비어 있습니다');
    if (!TR.includes(r.track)) err(w, `track='${r.track}' 는 ${TR.join('/')} 중 하나여야 합니다`);
    const key = r.track + '|' + r.name;
    if (seen.has(key)) err(w, '같은 대학 안에 track·name 이 같은 전형이 중복됩니다(비교 기능 키 충돌)');
    seen.add(key);
    if (!isInt(r.quota)) err(w, `quota=${JSON.stringify(r.quota)} 는 0 이상 정수여야 합니다`);
    if (!isStr(r.method)) err(w, 'method 가 비어 있습니다');
    for (const k of ['structure', 'min_flag', 'interview', 'elig'])
      if (!ENUM[k].includes(r[k])) err(w, `${k}='${r[k]}' 는 ${ENUM[k].join('/')} 중 하나여야 합니다`);
    if (r.min_flag !== '없음' && !isStr(r.min_text)) err(w, '수능최저가 있으면 min_text 가 필요합니다');
    if (r.reg != null && !isStr(r.reg)) err(w, 'reg(지역 요건)는 빈 문자열이 아니어야 합니다');
    if (!isStr(r.recommend)) err(w, 'recommend 가 비어 있습니다');
    if (r.pg != null && !(Number.isInteger(r.pg) && r.pg > 0)) err(w, `pg=${JSON.stringify(r.pg)} 는 양의 정수 또는 null 이어야 합니다`);
    if (r.stage != null && !(Number.isInteger(r.stage) && r.stage >= 0 && r.stage <= 6)) err(w, `stage=${JSON.stringify(r.stage)} 는 0~6 이어야 합니다`);
    if (r.h != null && !Array.isArray(r.h)) err(w, 'h 는 배열이어야 합니다');
    if (r.wt != null) checkWt(r.wt, w, r.wt_alt);
    else if (r.wt_alt != null) err(w, 'wt_alt 는 wt 와 함께 적어야 합니다');
    if ((r.fid != null || r.ft != null) && !(isStr(r.fid) && isStr(r.ft))) err(w, '행별 출처는 fid·ft 를 함께 적어야 합니다');
    if (r.track === '교과') checkSb(r, w);
    checkCommon(r, w);
  });
}

// 농어촌 전형(rur): 정원 내 rows 와 따로 두는 배열. 수집 전 대학은 rur 키 자체가 없다(빈 배열 = 농어촌 전형 없음 확인)
function checkRur(u, file) {
  if (u.rur == null) { if (u.rur_note != null) err(file, 'rur_note 는 rur 배열과 함께 적어야 합니다'); return }
  if (!Array.isArray(u.rur)) return err(file, 'rur 는 배열이어야 합니다');
  if (u.rur_note != null && !isStr(u.rur_note)) err(file, 'rur_note 는 빈 문자열이 아니어야 합니다');
  const seen = new Set();
  u.rur.forEach((r, i) => {
    const w = `${file} rur[${i}] ${r.name ?? ''}`;
    if (!isStr(r.name)) err(w, 'name 이 비어 있습니다');
    if (!TR.includes(r.track)) err(w, `track='${r.track}' 는 ${TR.join('/')} 중 하나여야 합니다`);
    const key = r.track + '|' + r.name + '|' + (r.campus || '') + '|' + r.cap + '|' + (r.dept || '');
    if (seen.has(key)) err(w, '같은 대학 안에 track·name 이 같은 농어촌 전형이 중복됩니다');
    seen.add(key);
    if (!AUD.includes(r.aud)) err(w, `aud='${r.aud}' 는 ${AUD.join('/')} 중 하나여야 합니다`);
    if (r.aud === '포함' && !isStr(r.aud_with)) err(w, '포함형은 aud_with(함께 지원하는 대상)가 필요합니다');
    if (!CAP.includes(r.cap)) err(w, `cap='${r.cap}' 는 ${CAP.join('/')} 중 하나여야 합니다`);
    if (!RQ.includes(r.rq)) err(w, `rq='${r.rq}' 는 ${RQ.join('/')} 중 하나여야 합니다`);
    if (!CARRY.includes(r.carry)) err(w, `carry='${r.carry}' 는 ${CARRY.join('/')} 중 하나여야 합니다`);
    if (r.track !== '정시' && r.carry === '별도') err(w, "carry='별도' 는 정시 행에만 씁니다");
    if (r.track === '정시' && r.carry === '없음') err(w, "정시 행의 carry 는 '별도'·'이월'·'미기재' 중 하나입니다");
    if (r.quota != null && !isInt(r.quota)) err(w, `quota=${JSON.stringify(r.quota)} 는 0 이상 정수여야 합니다`);
    if (r.quota == null && !(r.track === '정시' && r.carry === '이월')) err(w, 'quota 가 없을 수 있는 것은 수시 이월분만 뽑는 정시 행뿐입니다(그 밖에는 notes·rur_note 에 사유)');
    if (!isStr(r.method)) err(w, 'method 가 비어 있습니다');
    for (const k of ['structure', 'min_flag', 'interview'])
      if (!ENUM[k].includes(r[k])) err(w, `${k}='${r[k]}' 는 ${ENUM[k].join('/')} 중 하나여야 합니다`);
    if (r.min_flag !== '없음' && !isStr(r.min_text)) err(w, '수능최저가 있으면 min_text 가 필요합니다');
    if (r.pg != null && !(Number.isInteger(r.pg) && r.pg > 0)) err(w, `pg=${JSON.stringify(r.pg)} 는 양의 정수 또는 null 이어야 합니다`);
    if (r.h != null && !Array.isArray(r.h)) err(w, 'h 는 배열이어야 합니다');
    if ((r.fid != null || r.ft != null) && !(isStr(r.fid) && isStr(r.ft))) err(w, '행별 출처는 fid·ft 를 함께 적어야 합니다');
    if (u.rows.some(x => x.track === r.track && x.name === r.name)) err(w, '같은 전형이 rows 에도 있습니다(농어촌 전형은 rur 에만)');
    // 일반 전형과 같은 상세 정보(지원자격·추천, 교과 반영 과목·등급 환산, 정시 반영비율)
    if (!ENUM.elig.includes(r.elig)) err(w, `elig='${r.elig}' 는 ${ENUM.elig.join('/')} 중 하나여야 합니다`);
    if (!isStr(r.recommend)) err(w, 'recommend 가 비어 있습니다');
    if (r.stage != null && !(Number.isInteger(r.stage) && r.stage >= 0 && r.stage <= 6)) err(w, `stage=${JSON.stringify(r.stage)} 는 0~6 이어야 합니다`);
    if (r.track === '교과') checkSb(r, w);
    if (r.track === '종합' && !['서류형', '면접형'].includes(r.type)) err(w, `type='${r.type}' 는 서류형/면접형 중 하나여야 합니다`);
    if (r.wt != null) checkWt(r.wt, w, r.wt_alt);
    else if (r.wt_alt != null) err(w, 'wt_alt 는 wt 와 함께 적어야 합니다');
    checkCommon(r, w);
  });
}

// 대학 파일: data/universities/NNN-대학명.json, 파일명 순서 = 화면 기본 순서
const UDIR = P('data/universities');
const files = readdirSync(UDIR).filter(f => f.endsWith('.json')).sort();
const U = [], names = new Map();
for (const f of files) {
  const where = 'data/universities/' + f;
  let u;
  try { u = JSON.parse(readFileSync(join(UDIR, f), 'utf8')) } catch (e) { err(where, 'JSON 문법 오류 - ' + e.message); continue }
  const m = f.match(/^\d+-(.+)\.json$/);
  if (!m) err(where, "파일명은 '번호-대학명.json' 형식이어야 합니다");
  else if (m[1] !== u.u) err(where, `파일명의 대학명 '${m[1]}' 과 u='${u.u}' 가 다릅니다`);
  if (names.has(u.u)) err(where, `대학명 '${u.u}' 가 ${names.get(u.u)} 와 중복됩니다`);
  names.set(u.u, where);
  checkUniv(u, where);
  if (Array.isArray(u.rows)) checkRur(u, where);
  U.push(u);
}

// 캠퍼스 분리 항목: parent 는 수록된 다른 대학(본 항목)의 u 이고, 본 항목은 parent 를 갖지 않는다(한 단계만)
for (const u of U) {
  if (u.parent == null) continue;
  const w = names.get(u.u), p = U.find(x => x.u === u.parent);
  if (!isStr(u.parent) || !p) err(w, `parent='${u.parent}' 는 수록된 대학명이어야 합니다`);
  else if (p === u || p.parent != null) err(w, `parent='${u.parent}' 는 parent 가 없는 본 항목이어야 합니다`);
  else {
    if (!u.u.startsWith(p.u + '(')) err(w, `캠퍼스 항목 이름은 '${p.u}(캠퍼스)' 형식이어야 합니다`);
    if (p.g !== u.g) err(w, `대학 구분 g 가 본 항목(${p.u})과 같아야 합니다`);
  }
}

// 충족 판정 데이터(data/judge.json): tools/judge/build.py 가 대학 파일에서 만든다. 전형마다 1개, 원본 칸이 바뀌면 다시 만들어야 한다
const judgeSrc = r => createHash('sha1').update(['min_flag', 'min_text', 'elig', 'elig_text', 'recommend', 'reg'].map(k => String(r[k] ?? '')).join('\n')).digest('hex').slice(0, 10);
let J = { rows: {} };
try { J = JSON.parse(readFileSync(P('data/judge.json'), 'utf8')) } catch (e) { err('data/judge.json', '읽기 실패 - ' + e.message) }
{
  const want = new Set(), stale = [];
  for (const u of U) for (const r of u.rows) {
    const k = `${u.u}|${r.track}|${r.name}`;
    want.add(k);
    const j = J.rows[k];
    if (!j) err('data/judge.json', `'${k}' 항목이 없습니다. python3 tools/judge/build.py 를 실행하세요`);
    else if (j.src !== judgeSrc(r)) stale.push(k);
    else if (r.min_flag !== '없음' && !(j.m && j.m.length)) err('data/judge.json', `'${k}' 수능최저가 있는데 판정 규칙이 없습니다(tools/judge 보정 필요)`);
  }
  if (stale.length) err('data/judge.json', `수능최저·지원자격 문구가 바뀐 전형 ${stale.length}개(${stale.slice(0, 3).join(', ')}${stale.length > 3 ? ' 등' : ''}). python3 tools/judge/build.py 로 다시 만들고, 새 문구가 자동 분해되는지 tools/judge/README.md 대로 확인하세요`);
  const extra = Object.keys(J.rows).filter(k => !want.has(k));
  if (extra.length) err('data/judge.json', `없는 전형 ${extra.length}개(${extra.slice(0, 3).join(', ')}). python3 tools/judge/build.py 를 실행하세요`);
}

let V = [];
try { V = JSON.parse(readFileSync(P('data/versions.json'), 'utf8')) } catch (e) { err('data/versions.json', 'JSON 문법 오류 - ' + e.message) }
if (!Array.isArray(V) || !V.length) err('data/versions.json', '버전 기록이 1개 이상 있어야 합니다');
else V.forEach((v, i) => {
  if (!/^\d+(\.\d+)+$/.test(v.v)) err('data/versions.json', `[${i}] v='${v.v}' 형식 오류(예: 0.9)`);
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(v.t)) err('data/versions.json', `[${i}] t='${v.t}' 형식 오류(예: 2026-10-01 09:00)`);
  if (!isStr(v.note)) err('data/versions.json', `[${i}] note 가 비어 있습니다`);
  if (V.findIndex(x => x.v === v.v) !== i) err('data/versions.json', `버전 ${v.v} 가 중복됩니다`);
});

// 링크 공유 미리보기(카카오톡 등): 필수 태그와 이미지가 있는지, 큰 파비콘 data URI보다 앞에 있는지 확인
for (const k of ['og:title', 'og:description', 'og:image', 'og:url']) if (!template.includes(`property="${k}"`)) err('src/template.html', `${k} 메타 태그가 없습니다`);
if (template.indexOf('property="og:image"') > template.indexOf('@@ICON:')) err('src/template.html', 'og 메타 태그는 파비콘 링크보다 앞에 두어야 합니다(미리보기 수집기가 문서 앞부분만 읽을 수 있음)');
if (!existsSync(P('og.png'))) err('og.png', '공유 미리보기 이미지가 없습니다');
const json = JSON.stringify({ U, V, J: J.rows });
if (/<\/script|<!--/i.test(json)) err('data', "데이터에 '</script' 또는 '<!--' 문자열이 있으면 페이지가 깨집니다");

if (errors.length) {
  console.error(`데이터 검증 실패 ${errors.length}건:\n` + errors.map(e => '  - ' + e).join('\n'));
  process.exit(1);
}

// 파비콘: src/icons 의 PNG를 data URI로 넣어 단일 파일에서도 아이콘이 보이게 함
const filled = template.replace('/*@@DATA@@*/', () => json).replace('/*@@JUDGE@@*/', () => readFileSync(P('src/judge.js'), 'utf8'))
  .replace(/@@VER@@/g, () => V[V.length - 1].v + '-' + createHash('sha1').update(readFileSync(P('og.png'))).digest('hex').slice(0, 8)) // 공유 미리보기 이미지 캐시 갱신용(버전이나 og.png가 바뀌면 카카오톡 등이 새 이미지를 받음)
  .replace(/@@ICON:([\w.-]+)@@/g, (_, f) => 'data:image/png;base64,' + readFileSync(P('src/icons', f)).toString('base64'));
// 웹페이지(index.html)에는 앱 전용 부분을 넣지 않는다. 앱 전용 페이지(/app/)는 같은 화면에 설치 정보·서비스 워커 등록만 더한 것이다.
const html = filled.replace('@@APP_HEAD@@', '').replace('@@APP_TAIL@@', '').replace(/@@CHAT_HREF@@/g, 'chat/');
const APP_HEAD = '\n<link rel="manifest" href="manifest.webmanifest">\n<meta name="apple-mobile-web-app-title" content="2028 대입전형 시행계획">\n<meta name="robots" content="noindex">';
const APP_TAIL = "\n<script>\nif('serviceWorker' in navigator&&/^https?:$/.test(location.protocol))addEventListener('load',()=>{navigator.serviceWorker.register('sw.js').catch(()=>{})});\n</script>\n<script src=\"ios-hint.js\" defer></script>";
const appHtml = filled.replace('@@APP_HEAD@@', () => APP_HEAD).replace('@@APP_TAIL@@', () => APP_TAIL).replace(/@@CHAT_HREF@@/g, '../chat/');
// 버전 기록: 화면에서는 빼고 저장소의 CHANGELOG.md 로 남긴다(versions.json·대학별 hu 에서 생성)
const changelog = ['# 버전 기록', '',
  '> `data/versions.json`과 대학 파일의 `hu`에서 `node scripts/build.mjs`가 생성합니다. 직접 고치지 마세요.', '',
  ...[...V].reverse().flatMap(v => {
    const us = U.filter(u => u.hu.some(h => h.v === v.v)).map(u => {
      const h = u.hu.find(x => x.v === v.v);
      return `- **${u.u}** 항목 ${h.n}건` + (h.m.length ? ' · ' + h.m.join(' · ') : '');
    });
    return [`## v${v.v} (${v.t} KST)`, '', v.note, '', ...(us.length ? [...us, ''] : [])];
  })].join('\n');
// sitemap.xml: 마지막 수정일을 최신 버전 날짜로(검색엔진이 다시 읽어 가게)
const sitemap = readFileSync(P('sitemap.xml'), 'utf8').replace(/<lastmod>[^<]*<\/lastmod>/, `<lastmod>${V[V.length - 1].t.slice(0, 10)}</lastmod>`);
const rows = U.reduce((a, u) => a + u.rows.length, 0);
const rur = U.filter(u => Array.isArray(u.rur)), rurN = rur.reduce((a, u) => a + u.rur.length, 0);
const schools = new Set(U.map(u => u.parent || u.u)).size;
const summary = `대학 ${schools}곳(항목 ${U.length}) · 전형 ${rows}개${rur.length ? ` · 농어촌 ${rur.length}곳 ${rurN}개` : ''} · v${V[V.length - 1].v}`;
const APP_OUT = process.argv.includes('--app') ? process.argv[process.argv.indexOf('--app') + 1] : null;
if (APP_OUT) { // 배포용: 앱 전용 페이지를 지정한 폴더에 쓴다(저장소에는 커밋하지 않음)
  mkdirSync(APP_OUT, { recursive: true });
  writeFileSync(join(APP_OUT, 'index.html'), appHtml);
  console.log(`앱 전용 페이지 생성: ${join(APP_OUT, 'index.html')}`);
} else if (CHECK) {
  const cur = existsSync(P('index.html')) ? readFileSync(P('index.html'), 'utf8') : '';
  if (cur !== html) {
    console.error('index.html 이 data/·src/ 와 다릅니다. node scripts/build.mjs 를 실행한 뒤 index.html 도 커밋하세요.');
    process.exit(1);
  }
  if ((existsSync(P('CHANGELOG.md')) ? readFileSync(P('CHANGELOG.md'), 'utf8') : '') !== changelog) {
    console.error('CHANGELOG.md 가 data/ 와 다릅니다. node scripts/build.mjs 를 실행한 뒤 CHANGELOG.md 도 커밋하세요.');
    process.exit(1);
  }
  if (readFileSync(P('sitemap.xml'), 'utf8') !== sitemap) {
    console.error('sitemap.xml 날짜가 최신 버전과 다릅니다. node scripts/build.mjs 를 실행한 뒤 sitemap.xml 도 커밋하세요.');
    process.exit(1);
  }
  console.log(`검증 통과, index.html 최신 (${summary})`);
} else {
  writeFileSync(P('index.html'), html);
  writeFileSync(P('CHANGELOG.md'), changelog);
  writeFileSync(P('sitemap.xml'), sitemap);
  console.log(`index.html 생성 (${summary}, ${(Buffer.byteLength(html) / 1024).toFixed(0)}KB)`);
}
