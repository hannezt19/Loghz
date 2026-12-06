/* ================= CUACA HARI INI (BMKG - data resmi Indonesia, gratis tanpa API key) =================
 * v1.0.34: pindah dari Open-Meteo ke BMKG (data.bmkg.go.id) supaya lebih akurat untuk
 * wilayah Indonesia. BMKG TIDAK menerima koordinat lat/lon — lokasi ditentukan lewat
 * KODE WILAYAH tingkat 4 (kelurahan/desa) sesuai Kepmendagri 100.1.1-6117/2022.
 * Ganti kode di bawah ini jika titik representatif kebun berubah/pindah desa.
 * Cara cari kode wilayah baru: https://www.emsifa.com/api-wilayah-indonesia/ (utk nama
 * wilayah) lalu cocokkan ke https://data.bmkg.go.id/prakiraan-cuaca/ (utk format adm4).
 * WAJIB (syarat BMKG): tetap tampilkan "Sumber: BMKG" di UI & laporan — lihat
 * WEATHER_SOURCE_LABEL di bawah, dipakai di beranda-rekap.js & laporan-backup.js. */
const WEATHER_POINTS = {
  utara:   { label:'Wilayah Utara',   adm4:'18.02.13.2001' },
  selatan: { label:'Wilayah Selatan', adm4:'18.02.13.2003' }
};
const WEATHER_SOURCE_LABEL = 'BMKG';
const WEATHER_MAX_AGE = 3*60*60*1000; // 3 jam (BMKG memperbarui prakiraan ~2x sehari; data per slot 3 jam, jadi lebih sering dari ini tidak menambah akurasi)
let WEATHER = LS.get('v2_weather_cache', null); // {ts, utara:{...}, selatan:{...}}
let WEATHER_LOG = LS.get('v2_weather_log', []); // [{date, utara:{...}, selatan:{...}}]
let weatherLoading = false;
let weatherLastError = null; // pesan error fetch terakhir, null kalau update terakhir berhasil
function saveWeatherLog(){ LS.set('v2_weather_log', WEATHER_LOG); }
/* Kode cuaca BMKG (field "weather" di respons API) — BEDA dari kode WMO yang dipakai
 * Open-Meteo dulu. Referensi resmi: https://data.bmkg.go.id/prakiraan-cuaca/
 * Beberapa dataset BMKG lain (mis. CSV per-kecamatan) memakai varian +100 untuk kode
 * yang sama (0/100, 1/101, dst) — normalizeBmkgCode() menangani keduanya sekaligus
 * supaya kalau suatu saat endpoint berubah varian, mapping ini tidak ikut rusak. */
const BMKG_WEATHER_MAP = {
  0:['Cerah','☀️'], 1:['Cerah Berawan','🌤️'], 2:['Cerah Berawan','🌤️'],
  3:['Berawan','☁️'], 4:['Berawan Tebal','☁️'],
  5:['Udara Kabur','🌫️'], 10:['Asap','🌫️'], 45:['Kabut','🌫️'],
  60:['Hujan Ringan','🌦️'], 61:['Hujan Sedang','🌧️'], 63:['Hujan Lebat','🌧️'],
  80:['Hujan Lokal','🌧️'], 95:['Hujan Petir','⛈️'], 97:['Hujan Petir','⛈️']
};
function normalizeBmkgCode(code){
  if(code===null || code===undefined || code==='') return null;
  const n = Number(code);
  if(isNaN(n)) return null;
  return n>=100 ? n-100 : n;
}
function weatherInfo(code, descFallback){
  const n = normalizeBmkgCode(code);
  const found = BMKG_WEATHER_MAP[n];
  if(found) return found;
  // Kode tidak dikenali (BMKG kadang pakai kode di luar dokumentasi publik) -
  // pakai teks asli dari BMKG (weather_desc) kalau tersedia, jangan tampilkan "Tidak Diketahui".
  return [descFallback || 'Tidak Diketahui', '🌡️'];
}
/* Kategori kondisi cuaca untuk kolom Kondisi di cetak PDF (5 kategori) - dipakai bareng
 * oleh weatherCategoryLabel() di peta.js untuk menampilkan teks singkat.
 * descFallback: teks weather_desc asli dari BMKG, dipakai untuk menebak kategori kalau
 * kode angkanya tidak dikenali (lihat komentar weatherInfo() di atas). */
function weatherIconCategory(code, descFallback){
  const n = normalizeBmkgCode(code);
  if(n===0 || n===1 || n===2) return 'cerah';
  if(n===3 || n===4 || n===5 || n===10 || n===45) return 'berawan';
  if(n===60 || n===61) return 'hujan_ringan';
  if(n===63 || n===80) return 'hujan_lebat';
  if(n===95 || n===97) return 'badai';
  if(descFallback){
    const d = descFallback.toLowerCase();
    if(d.includes('petir')) return 'badai';
    if(d.includes('lebat')) return 'hujan_lebat';
    if(d.includes('hujan')) return 'hujan_ringan';
    if(d.includes('cerah') && !d.includes('berawan')) return 'cerah';
  }
  return 'berawan';
}
function jamLabel(h){ return String(h).padStart(2,'0')+'.00'; }
/* Cari slot data (dari w.hours) yang jamnya PALING DEKAT dengan jam sekarang
 * (real-time, dihitung ulang tiap kali dipanggil — BUKAN disimpan di cache).
 * Dipakai supaya ikon & suhu utama di kartu Cuaca Hari Ini selalu mengikuti
 * jam berjalan, terpisah dari "rep" (slot terpanas/hujan terderas) yang
 * dipakai untuk baris peringatan di bawahnya. */
function currentWeatherSlot(hours){
  if(!hours || !hours.length) return null;
  const nowHour = new Date().getHours();
  return hours.reduce((best,s)=> Math.abs(s.hour-nowHour) < Math.abs(best.hour-nowHour) ? s : best, hours[0]);
}
/* Titik Embun (Dew Point) - rumus Magnus, dihitung manual karena BMKG tidak
 * menyediakan field ini langsung (beda dari Open-Meteo dulu yang punya dew_point_2m). */
function hitungTitikEmbun(tempC, humidity){
  if(tempC===null || tempC===undefined || humidity===null || humidity===undefined || humidity<=0) return null;
  const a=17.27, b=237.7;
  const alpha = ((a*tempC)/(b+tempC)) + Math.log(humidity/100);
  return (b*alpha)/(a-alpha);
}
/* Suhu Terasa (Apparent Temperature) - rumus Steadman/BOM, dihitung manual karena
 * BMKG tidak menyediakan field ini langsung. windKmh dikonversi ke m/s di dalam rumus. */
function hitungSuhuTerasa(tempC, humidity, windKmh){
  if(tempC===null || tempC===undefined || humidity===null || humidity===undefined) return null;
  const e = (humidity/100) * 6.105 * Math.exp((17.27*tempC)/(237.7+tempC));
  const windMs = (windKmh||0)/3.6;
  return tempC + 0.33*e - 0.70*windMs - 4.0;
}
/* Kode cuaca yang dianggap "hujan" (dipakai buat nentuin isRain & wakil/representative slot).
 * Dicek pakai normalizeBmkgCode() supaya varian +100 ikut tercakup. */
const BMKG_RAIN_CODES = [60,61,63,80,95,97];
function isKodeHujan(code){
  const n = normalizeBmkgCode(code);
  return n!==null && BMKG_RAIN_CODES.includes(n);
}
/* ================= PENGOLAHAN DATA BMKG (v1.0.44) =================
 * Respons BMKG = prakiraan 3 hari (hari ini + 2 hari ke depan), tiap hari per-3-jam.
 * Alur baru:
 *  1. Setiap "snapshot" (hasil fetch dari app ATAU dari tugas latar belakang Android
 *     tiap 3 jam) diproses lewat terapkanSnapshotCuaca().
 *  2. CATATAN HARIAN (WEATHER_LOG) disimpan per SLOT 3-jam. Selama periode sebuah slot
 *     belum selesai, nilainya ditimpa prakiraan terbaru. Begitu periodenya lewat, slot
 *     DIBEKUKAN (tidak ditimpa lagi) -> nilai yang tersimpan = prakiraan paling dekat
 *     dengan kejadian. Tiap slot menyimpan `ts` (kapan data itu diambil).
 *  3. Tampilan kartu memakai catatan hari ini + 2 hari ke depan dari snapshot terbaru.
 * CATATAN: BMKG hanya memberi PRAKIRAAN (bukan data pengamatan alat ukur), jadi ini
 * catatan "prakiraan BMKG yang dibekukan per slot", bukan curah hujan hasil ukur. */
const SLOT_DURASI_JAM = 3;
const WEATHER_NEXT_DAYS = 2;
function isoDariDate(d){ return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); }
/* Respons mentah BMKG -> daftar slot seragam (semua hari yang ada di respons). */
function slotsDariRaw(data){
  const cuacaArr = (data && data.data && data.data[0] && data.data[0].cuaca) || (data && data.cuaca) || [];
  const allSlots = [].concat.apply([], cuacaArr);
  return allSlots.map(raw=>{
    const dt = raw.local_datetime || raw.datetime || '';
    return {
      dateStr: dt.slice(0,10),
      hour: parseInt(dt.slice(11,13),10),
      code: raw.weather,
      desc: raw.weather_desc || raw.weather_desc_en || null,
      t: (raw.t!==undefined && raw.t!==null) ? raw.t : null,
      hu: (raw.hu!==undefined && raw.hu!==null) ? raw.hu : null,
      ws: (raw.ws!==undefined && raw.ws!==null) ? raw.ws : null, // km/jam
      windDir: (raw.wd_deg!==undefined && raw.wd_deg!==null) ? raw.wd_deg : null,
      cloud: (raw.tcc!==undefined && raw.tcc!==null) ? raw.tcc : null,
      precipMm: (raw.tp!==undefined && raw.tp!==null) ? raw.tp : null, // curah hujan per slot 3 jam
      visibility: (raw.vs!==undefined && raw.vs!==null) ? raw.vs : null // meter
    };
  }).filter(s=>s.dateStr && !isNaN(s.hour));
}
/* Balikan dari format `hours` (yang tersimpan di log) ke bentuk slot seragam. */
function slotDariHour(h){
  return { hour:h.hour, code:h.code, desc:h.desc, t:h.temp, hu:h.humidity, ws:h.wind, windDir:h.windDir,
           cloud:h.cloud, precipMm:h.precipMm, visibility:h.visibility, ts:h.ts||null };
}
/* Ringkas kumpulan slot SATU hari jadi ringkasan harian (+ rincian per jam). */
function ringkasDariSlots(slotsIn, dateStr){
  const slotsToday = slotsIn.slice().sort((a,b)=>a.hour-b.hour);
  // Wakil (representative) slot: kalau ada hujan, slot hujan dengan curah tertinggi;
  // kalau tidak ada hujan sama sekali, slot dengan suhu tertinggi.
  const rainSlots = slotsToday.filter(s=>isKodeHujan(s.code));
  const isRain = rainSlots.length > 0;
  let rep = null;
  if(isRain){
    rep = rainSlots.reduce((best,s)=> (s.precipMm||0) > (best.precipMm||0) ? s : best, rainSlots[0]);
  } else if(slotsToday.length){
    rep = slotsToday.reduce((best,s)=> (s.t!==null && s.t > (best.t===null?-999:best.t)) ? s : best, slotsToday[0]);
  }
  const repDesc = rep ? (rep.desc || weatherInfo(rep.code)[0]) : '-';
  const tVals = slotsToday.map(s=>s.t).filter(v=>v!==null);
  const tmax = tVals.length ? Math.max(...tVals) : null;
  const tmin = tVals.length ? Math.min(...tVals) : null;
  const huVals = slotsToday.map(s=>s.hu).filter(v=>v!==null);
  const humidityAvg = huVals.length ? huVals.reduce((a,b)=>a+b,0)/huVals.length : null;
  const wsVals = slotsToday.map(s=>s.ws).filter(v=>v!==null);
  const windAvg = wsVals.length ? wsVals.reduce((a,b)=>a+b,0)/wsVals.length : null;
  const windMaxSpeed = wsVals.length ? Math.max(...wsVals) : null; // BMKG tidak punya data hembusan puncak
  /* Arah angin rata-rata: komponen vektor (sin/cos) dibobot kecepatan (350° & 10° -> ~0°, bukan 180°). */
  let windDirAvg = null;
  const windDirData = slotsToday.filter(s=>s.windDir!==null && s.ws!==null);
  if(windDirData.length){
    let sx=0, sy=0;
    windDirData.forEach(s=>{ const rad=s.windDir*Math.PI/180; const w=Math.max(s.ws,0.1); sx += Math.cos(rad)*w; sy += Math.sin(rad)*w; });
    let deg = Math.atan2(sy,sx)*180/Math.PI;
    if(deg<0) deg += 360;
    windDirAvg = deg;
  }
  const precipSum = slotsToday.reduce((sum,s)=>sum+(s.precipMm||0), 0);
  const hours = slotsToday.map(s=>({
    hour: s.hour, temp: s.t, feels: hitungSuhuTerasa(s.t, s.hu, s.ws),
    code: s.code, desc: s.desc, precipMm: s.precipMm, humidity: s.hu,
    dewPoint: hitungTitikEmbun(s.t, s.hu), wind: s.ws, windDir: s.windDir,
    cloud: s.cloud, visibility: s.visibility, ts: s.ts || null
  }));
  return {
    date: dateStr, slotCount: slotsToday.length,
    tmax, tmin,
    isRain, rainHour: rep ? rep.hour : null, rainMm: rep ? (rep.precipMm||0) : 0,
    rainKategori: rep ? (rep.desc || weatherInfo(rep.code)[0]) : '-',
    repTemp: rep ? rep.t : null, repCode: rep ? rep.code : null, repDesc,
    precipSum, humidityAvg, windMaxSpeed, windAvg, windDirAvg,
    hours
  };
}
/* Gabungkan slot catatan lama dengan slot dari snapshot baru (ts = waktu snapshot diambil).
 * Slot ditimpa HANYA kalau belum ada, atau periodenya (jam..jam+3) belum selesai saat
 * snapshot diambil. Slot yang periodenya sudah lewat = beku. */
function gabungSlotCatatan(lama, baru, ts, dateStr){
  const base = new Date(dateStr+'T00:00:00').getTime();
  const peta = {};
  lama.forEach(s=>{ peta[s.hour] = s; });
  baru.forEach(b=>{
    const akhir = base + (b.hour + SLOT_DURASI_JAM)*3600000;
    if(!peta[b.hour] || ts < akhir) peta[b.hour] = Object.assign({}, b, {ts: ts});
  });
  return Object.keys(peta).map(k=>peta[k]);
}
/* Proses SATU snapshot (respons mentah 2 wilayah). Memperbarui WEATHER_LOG (belum disimpan —
 * pemanggil yang memanggil simpanCacheCuaca()) dan mengembalikan objek untuk WEATHER. */
function terapkanSnapshotCuaca(rawU, rawS, ts, src){
  const tglSnap = isoDariDate(new Date(ts));
  const hasil = { ts: ts, date: tglSnap, src: src || 'app' };
  let entry = WEATHER_LOG.find(w=>w.date===tglSnap);
  if(!entry){ entry = { date: tglSnap, utara: null, selatan: null }; WEATHER_LOG.push(entry); }
  [['utara',rawU],['selatan',rawS]].forEach(pair=>{
    const key = pair[0];
    const slots = slotsDariRaw(pair[1]);
    const hariIni = slots.filter(s=>s.dateStr===tglSnap);
    const lama = (entry[key] && entry[key].hours) ? entry[key].hours.map(slotDariHour) : [];
    const gabung = gabungSlotCatatan(lama, hariIni, ts, tglSnap);
    if(gabung.length) entry[key] = ringkasDariSlots(gabung, tglSnap);
    const tglLain = Array.from(new Set(slots.map(s=>s.dateStr).filter(d=>d>tglSnap))).sort().slice(0, WEATHER_NEXT_DAYS);
    const next = tglLain.map(d=> ringkasDariSlots(slots.filter(s=>s.dateStr===d).map(s=>Object.assign({}, s, {ts: ts})), d));
    hasil[key] = Object.assign({ date: tglSnap, hours: [], slotCount: 0 }, entry[key] || {}, { next: next });
  });
  if(!entry.utara && !entry.selatan) WEATHER_LOG.splice(WEATHER_LOG.indexOf(entry), 1);
  return hasil;
}
/* Pandangan data untuk HARI INI (tanggal real-time): {today, next[]} atau null kalau data
 * yang ada tidak mencakup hari ini (mis. offline sejak kemarin). */
function weatherView(key){
  const w = WEATHER ? WEATHER[key] : null;
  if(!w) return null;
  const cands = [w].concat(w.next || []).filter(c=>c && c.date && c.hours && c.hours.length);
  const idx = cands.findIndex(c=>c.date===todayIso());
  if(idx<0) return null;
  return { today: cands[idx], next: cands.slice(idx+1) };
}
function cuacaSegar(){
  return !!(WEATHER && WEATHER.ts && (Date.now()-WEATHER.ts) < WEATHER_MAX_AGE && weatherView('utara') && weatherView('selatan'));
}
/* Hujan KE DEPAN vs yang SUDAH LEWAT (slot dianggap lewat kalau jam+3 <= sekarang). */
function hujanKedepan(hours){
  const d = new Date();
  const nowH = d.getHours() + d.getMinutes()/60;
  const tertinggi = arr => arr.length ? arr.reduce((b,s)=>(s.precipMm||0)>(b.precipMm||0)?s:b, arr[0]) : null;
  const hujan = (hours||[]).filter(h=>isKodeHujan(h.code));
  return {
    ke: tertinggi(hujan.filter(h=>h.hour+SLOT_DURASI_JAM > nowH)),
    lalu: tertinggi(hujan.filter(h=>h.hour+SLOT_DURASI_JAM <= nowH))
  };
}

/* Konversi derajat arah angin (meteorologi: arah DARI mana angin bertiup) ke mata angin Indonesia. */
const ARAH_ANGIN_PANJANG = ['Utara','Timur Laut','Timur','Tenggara','Selatan','Barat Daya','Barat','Barat Laut'];
const ARAH_ANGIN_SINGKAT = ['U','TL','T','TG','S','BD','B','BL'];
function derajatKeArahAngin(deg, singkat){
  if(deg===null || deg===undefined || isNaN(deg)) return '-';
  const idx = Math.round(deg/45) % 8;
  return (singkat ? ARAH_ANGIN_SINGKAT : ARAH_ANGIN_PANJANG)[idx];
}
function formatArahAngin(deg){
  if(deg===null || deg===undefined || isNaN(deg)) return '-';
  return derajatKeArahAngin(deg, true)+' ('+Math.round(deg)+'\u00b0)';
}
/* Indeks Panas (Heat Index) dihitung manual dari suhu+kelembapan (rumus NOAA).
 * Hanya relevan saat cukup panas & lembap, di luar itu dikembalikan null. */
function hitungIndeksPanas(tempC, humidity){
  if(tempC===null || tempC===undefined || humidity===null || humidity===undefined || tempC < 27) return null;
  const T = tempC*9/5+32;
  const R = humidity;
  const HI = -42.379 + 2.04901523*T + 10.14333127*R - 0.22475541*T*R
    - 0.00683783*T*T - 0.05481717*R*R + 0.00122874*T*T*R
    + 0.00085282*T*R*R - 0.00000199*T*T*R*R;
  return (HI-32)*5/9;
}
/* ================= PENGAMBILAN DATA (app + tugas latar belakang Android) ================= */
async function fetchRawWilayah(point){
  const url = `https://api.bmkg.go.id/publik/prakiraan-cuaca?adm4=${point.adm4}`;
  const resp = await fetch(url);
  if(!resp.ok) throw new Error('HTTP '+resp.status);
  const data = await resp.json();
  const cuacaOk = data && ((data.data && data.data[0] && Array.isArray(data.data[0].cuaca)) || Array.isArray(data.cuaca));
  if(!cuacaOk) throw new Error('Format data BMKG tidak dikenali (cek kode wilayah adm4)');
  return data;
}
function simpanCacheCuaca(){
  WEATHER_LOG.sort((a,b)=>a.date.localeCompare(b.date));
  LS.set('v2_weather_cache', WEATHER);
  saveWeatherLog();
}
/* Plugin native WeatherBg (WorkManager) — hanya ada di APK. Tiap 3 jam Android mengambil
 * data BMKG sendiri walau app tertutup, menaruhnya di antrean; app menariknya saat dibuka. */
let cuacaLatarTerjadwal = false;
function getWeatherBg(){
  try{
    if(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform()
       && window.Capacitor.Plugins && window.Capacitor.Plugins.WeatherBg) return window.Capacitor.Plugins.WeatherBg;
  }catch(e){}
  return null;
}
async function sinkronCuacaLatar(){
  const p = getWeatherBg();
  if(!p) return 0;
  if(!cuacaLatarTerjadwal){
    try{
      await p.schedule({ utara: WEATHER_POINTS.utara.adm4, selatan: WEATHER_POINTS.selatan.adm4, intervalHours: 3 });
      cuacaLatarTerjadwal = true;
    }catch(e){ console.warn('Gagal menjadwalkan cuaca latar belakang:', e); }
  }
  let items = [];
  try{ const r = await p.drain(); items = (r && r.items) || []; }
  catch(e){ console.warn('Gagal menarik antrean cuaca latar belakang:', e); return 0; }
  items.sort((a,b)=>a.ts-b.ts);
  let n = 0;
  items.forEach(it=>{
    try{
      const h = terapkanSnapshotCuaca(JSON.parse(it.utara), JSON.parse(it.selatan), it.ts, 'latar');
      if(!WEATHER || !WEATHER.ts || h.ts >= WEATHER.ts) WEATHER = h;
      n++;
    }catch(e){ console.warn('Snapshot cuaca latar belakang dilewati:', e); }
  });
  if(n) simpanCacheCuaca();
  return n;
}
async function fetchWeatherIfNeeded(force){
  if(weatherLoading) return;
  weatherLoading = true;
  if(force) renderBerandaIfActive();
  let berubah = false;
  try{
    const n = await sinkronCuacaLatar();
    if(n){ berubah = true; weatherLastError = null; }
    if(force || !cuacaSegar()){
      berubah = true;
      const [u, s] = await Promise.all([
        fetchRawWilayah(WEATHER_POINTS.utara),
        fetchRawWilayah(WEATHER_POINTS.selatan)
      ]);
      const h = terapkanSnapshotCuaca(u, s, Date.now(), 'app');
      if(!WEATHER || !WEATHER.ts || h.ts >= WEATHER.ts) WEATHER = h;
      simpanCacheCuaca();
      weatherLastError = null;
    }
  }catch(err){
    // TypeError generik dari fetch() (mis. "Failed to fetch") hampir selalu = diblokir CORS / tidak ada internet.
    const raw = (err && err.message) ? err.message : 'Gagal mengambil data cuaca';
    weatherLastError = (err instanceof TypeError) ? raw+' (kemungkinan diblokir CORS atau tidak ada internet)' : raw;
    console.warn('Gagal ambil data cuaca:', weatherLastError);
  }finally{
    weatherLoading = false;
    if(berubah || force) renderBerandaIfActive();
  }
}
function renderBerandaIfActive(){
  const host = document.getElementById('screen-beranda');
  if(host && host.classList.contains('active')) renderBeranda();
}
/* Hanya kartu cuaca yang digambar ulang (bukan seluruh Beranda) supaya ringan. */
function perbaruiKartuCuaca(){
  const host = document.getElementById('screen-beranda');
  const el = document.getElementById('cuaca-wrap');
  if(el && host && host.classList.contains('active')) el.innerHTML = kartuCuacaHtml();
}
setInterval(()=>{ fetchWeatherIfNeeded(); perbaruiKartuCuaca(); }, 5*60*1000);
document.addEventListener('visibilitychange', ()=>{ if(!document.hidden){ fetchWeatherIfNeeded(); perbaruiKartuCuaca(); } });

/* ================= KARTU CUACA BERANDA ================= */
function labelHariCuaca(d){ return ['Hari ini','Besok','Lusa'][d] || ('H+'+d); }
function kartuCuacaHtml(){
  const kartu = ['utara','selatan'].map(key=>{
    const label = WEATHER_POINTS[key].label;
    const v = weatherView(key);
    if(!v){
      return `<div class="card" style="flex:1;display:flex;flex-direction:column;justify-content:center;align-items:center;gap:6px;min-width:0;">
        <div class="field-sub">${weatherLoading?'Memuat…':label+' belum ada data'}</div>
        ${!weatherLoading?`<button class="pill-btn sm outline" onclick="fetchWeatherIfNeeded(true)">Muat Cuaca</button>`:''}
      </div>`;
    }
    const w = v.today;
    const info = weatherInfo(w.repCode, w.repDesc);
    const curSlot = currentWeatherSlot(w.hours);
    const curInfo = curSlot ? weatherInfo(curSlot.code, curSlot.desc) : info;
    const hj = hujanKedepan(w.hours);
    const adaHujan = !!hj.ke;
    const namaHujan = s => (s.desc || weatherInfo(s.code)[0]);
    let warnText, subText;
    if(hj.ke){
      warnText = `${weatherInfo(hj.ke.code)[1]} ${namaHujan(hj.ke)} sekitar ${jamLabel(hj.ke.hour)}`;
      subText = `Prakiraan curah hujan ${(hj.ke.precipMm||0).toFixed(1)} mm (per 3 jam)`;
    } else if(hj.lalu){
      warnText = 'Tidak ada hujan lagi hari ini';
      subText = `Sudah lewat: ${namaHujan(hj.lalu)} sekitar ${jamLabel(hj.lalu.hour)} (${(hj.lalu.precipMm||0).toFixed(1)} mm)`;
    } else {
      warnText = 'Tidak ada potensi hujan';
      subText = `Prakiraan curah hujan hari ini ${(w.precipSum||0).toFixed(1)} mm`;
    }
    const bgTop = adaHujan ? 'background:rgba(179,38,30,0.12);' : '';
    const border = adaHujan ? 'border-color:#F0C4BE;' : '';
    const warnColor = adaHujan ? '#B3261E' : 'var(--success)';
    const nextHtml = v.next.map((n,i)=>{
      const ni = weatherInfo(n.repCode, n.repDesc);
      const mm = (n.precipSum||0);
      return `<div onclick="openWeatherDetailModal('${key}',${i+1})" style="flex:1;min-width:0;text-align:center;cursor:pointer;background:var(--surface-container);border-radius:10px;padding:6px 2px;">
        <div style="font-size:10px;font-weight:700;color:var(--on-surface-variant);">${labelHariCuaca(i+1)}</div>
        <div style="font-size:18px;line-height:1.3;">${ni[1]}</div>
        <div style="font-size:11px;font-weight:800;">${n.tmin!==null?Math.round(n.tmin):'-'}&deg;/${n.tmax!==null?Math.round(n.tmax):'-'}&deg;</div>
        <div style="font-size:10px;font-weight:${n.isRain?'800':'400'};color:${n.isRain?'#B3261E':'var(--on-surface-variant)'};">${mm.toFixed(1)} mm</div>
      </div>`;
    }).join('');
    return `<div class="card" style="flex:1;padding:0;overflow:hidden;min-width:0;${border}">
      <div style="padding:14px 14px 10px;${bgTop}">
        <div style="font-size:11px;font-weight:700;color:${adaHujan?'#7A2618':'var(--on-surface-variant)'};text-transform:uppercase;letter-spacing:.05em;">${label}</div>
        <div style="display:flex;align-items:center;gap:8px;margin-top:6px;">
          <div style="font-size:26px;line-height:1;flex-shrink:0;">${curInfo[1]}</div>
          <div style="min-width:0;">
            <div style="display:flex;align-items:baseline;gap:6px;">
              <div style="font-weight:800;font-size:22px;line-height:1.1;">${curSlot&&curSlot.temp!==null?Math.round(curSlot.temp):'-'}&deg;</div>
              <div style="font-size:11px;font-weight:700;color:var(--on-surface-variant);text-transform:uppercase;letter-spacing:.05em;">${curSlot?formatArahAngin(curSlot.windDir):'-'}</div>
            </div>
            <div style="font-size:10px;color:var(--on-surface-variant);">pukul ${curSlot?jamLabel(curSlot.hour):'-'}</div>
            <div style="font-size:11px;color:var(--on-surface-variant);">${escapeHtml(curInfo[0])}</div>
            <div style="font-size:10px;color:var(--on-surface-variant);margin-top:1px;">Min/Maks hari ini: ${w.tmin!==null?Math.round(w.tmin):'-'}&deg;/${w.tmax!==null?Math.round(w.tmax):'-'}&deg;</div>
          </div>
        </div>
        <div style="margin-top:8px;">
          <div style="font-size:11px;font-weight:800;color:${warnColor};">${escapeHtml(warnText)}</div>
          <div style="font-size:10px;color:var(--on-surface-variant);">${escapeHtml(subText)}</div>
        </div>
      </div>
      ${nextHtml ? `<div style="display:flex;gap:6px;padding:0 10px 4px;">${nextHtml}</div>` : ''}
      <div style="padding:8px 14px 12px;">
        <button class="pill-btn sm outline" style="width:100%;" onclick="openWeatherDetailModal('${key}')">Detail per jam</button>
      </div>
    </div>`;
  }).join('');
  let waktu = '';
  if(WEATHER && WEATHER.ts){
    const d = new Date(WEATHER.ts);
    const jam = d.toLocaleTimeString('id-ID',{hour:'2-digit',minute:'2-digit'});
    const tgl = isoDariDate(d)===todayIso() ? '' : d.getDate()+'/'+(d.getMonth()+1)+' ';
    waktu = `Diperbarui ${tgl}${jam}${WEATHER.src==='latar'?' (otomatis)':''}`;
  }
  return `<div class="section-eyebrow">Cuaca Hari Ini</div>
    <div style="display:flex;gap:10px;">${kartu}</div>
    <div style="display:flex;flex-direction:column;align-items:flex-end;gap:2px;font-size:10px;color:var(--on-surface-variant);margin:2px 2px 8px;">
      <div style="display:flex;align-items:center;gap:6px;">
        <span>${weatherLastError ? `<span style="color:var(--secondary);font-weight:700;">Gagal update, masih data lama</span> &middot; ` : ''}${waktu}${waktu?' &middot; ':''}sumber ${WEATHER_SOURCE_LABEL}</span>
        ${!weatherLoading?`<button class="icon-btn" style="width:22px;height:22px;" title="Refresh cuaca" onclick="fetchWeatherIfNeeded(true)">${ic('sync',14)}</button>`:''}
      </div>
      ${weatherLastError ? `<div style="color:var(--secondary);">Detail: ${escapeHtml(weatherLastError)}</div>` : ''}
    </div>`;
}

/* ================= DETAIL CUACA PER JAM ================= */
let weatherDetailState = null; // {region, day, idx}
function ringkasanHariCuaca(region, day){
  const v = weatherView(region);
  if(!v) return null;
  return day===0 ? v.today : (v.next[day-1] || null);
}
function idxAwalDetail(w, day){
  if(day===0){
    const cur = currentWeatherSlot(w.hours);
    const i = cur ? w.hours.indexOf(cur) : 0;
    return i<0 ? 0 : i;
  }
  const target = (w.isRain && w.rainHour!==null) ? w.rainHour : 12;
  let best = 0;
  w.hours.forEach((h,i)=>{ if(Math.abs(h.hour-target) < Math.abs(w.hours[best].hour-target)) best = i; });
  return best;
}
function openWeatherDetailModal(region, day){
  day = day || 0;
  const w = ringkasanHariCuaca(region, day);
  if(!w || !w.hours || !w.hours.length){ toast('Data jam belum tersedia, coba muat ulang cuaca'); return; }
  weatherDetailState = { region, day, idx: idxAwalDetail(w, day) };
  openModal(renderWeatherDetailHtml());
}
function refreshWeatherDetail(){
  const sheet = document.getElementById('modalSheet');
  if(sheet) sheet.innerHTML = renderWeatherDetailHtml();
}
function selectWeatherHour(idx){
  weatherDetailState.idx = idx;
  refreshWeatherDetail();
}
function selectWeatherDay(day){
  const w = ringkasanHariCuaca(weatherDetailState.region, day);
  if(!w || !w.hours.length) return;
  weatherDetailState.day = day;
  weatherDetailState.idx = idxAwalDetail(w, day);
  refreshWeatherDetail();
}
function renderWeatherDetailHtml(){
  const {region, day, idx} = weatherDetailState;
  const v = weatherView(region);
  const w = ringkasanHariCuaca(region, day);
  const label = WEATHER_POINTS[region].label;
  const h = w.hours[idx];
  const info = weatherInfo(h.code, h.desc);
  const heatIdx = hitungIndeksPanas(h.temp, h.humidity);
  const tabsHtml = [0].concat(v.next.map((n,i)=>i+1)).map(d=>{
    const aktif = d===day;
    return `<button onclick="selectWeatherDay(${d})" style="flex:1;border:0;border-radius:100px;padding:7px 4px;font-size:12px;font-weight:700;cursor:pointer;${aktif?'background:var(--primary);color:#fff;':'background:var(--surface-container);color:var(--on-surface-variant);'}">${labelHariCuaca(d)}</button>`;
  }).join('');
  const stripHtml = w.hours.map((hh,i)=>{
    const active = i===idx;
    return `<div onclick="selectWeatherHour(${i})" style="flex:0 0 auto;text-align:center;padding:8px 10px;border-radius:10px;cursor:pointer;${active?'background:var(--primary);color:#fff;':'background:var(--surface-container);'}">
      <div style="font-size:11px;${active?'color:rgba(255,255,255,.85);':'color:var(--on-surface-variant);'}">${String(hh.hour).padStart(2,'0')}</div>
      <div style="font-size:16px;margin:2px 0;">${weatherInfo(hh.code)[1]}</div>
      <div style="font-size:12px;font-weight:800;">${hh.temp!==null?Math.round(hh.temp):'-'}&deg;</div>
    </div>`;
  }).join('');
  const baris = (lbl,val)=>`<tr><td style="padding:6px 0;color:var(--on-surface-variant);border-bottom:1px solid var(--outline-variant);">${lbl}</td><td style="text-align:right;padding:6px 0;font-weight:700;border-bottom:1px solid var(--outline-variant);">${val}</td></tr>`;
  const slotTotal = Math.round(24/SLOT_DURASI_JAM);
  const catatanHariIni = day===0 ? `
    <div style="font-size:10px;color:var(--on-surface-variant);margin-top:8px;">Catatan hari ini: ${w.hours.length} dari ${slotTotal} slot terekam. Slot yang sudah lewat dibekukan (tidak ditimpa prakiraan baru).</div>` : '';
  return `
    <div class="mhead"><h2>Detail Cuaca &middot; ${escapeHtml(label)}</h2><button class="mclose" onclick="closeModal()">&times;</button></div>
    <div style="display:flex;gap:6px;margin-bottom:10px;">${tabsHtml}</div>
    <div style="display:flex;gap:8px;overflow-x:auto;padding:4px 2px 12px;">${stripHtml}</div>
    <div style="font-size:13px;font-weight:700;margin-bottom:6px;">Jam ${jamLabel(h.hour)} &middot; ${escapeHtml(info[0])}</div>
    <table style="width:100%;font-size:13px;border-collapse:collapse;">
      ${baris('Suhu', (h.temp!==null?Math.round(h.temp):'-')+'&deg;')}
      ${baris('Suhu terasa*', (h.feels!==null?Math.round(h.feels):'-')+'&deg;')}
      ${heatIdx!==null?baris('Indeks panas', Math.round(heatIdx)+'&deg;'):''}
      ${baris('Curah hujan (per 3 jam)', (h.precipMm||0).toFixed(1)+' mm')}
      ${baris('Angin', Math.round(h.wind||0)+' km/j')}
      ${baris('Arah angin', formatArahAngin(h.windDir))}
      ${baris('Kelembapan', Math.round(h.humidity||0)+'%')}
      ${baris('Titik embun*', (h.dewPoint!==null?Math.round(h.dewPoint):'-')+'&deg;')}
      ${baris('Tutupan awan', Math.round(h.cloud||0)+'%')}
      ${baris('Jarak pandang', (h.visibility!==null?(h.visibility/1000).toFixed(1):'-')+' km')}
    </table>
    <div style="font-size:10px;color:var(--on-surface-variant);margin-top:4px;">*dihitung dari suhu &amp; kelembapan, bukan data langsung BMKG</div>
    <div style="display:flex;justify-content:space-between;font-size:12px;color:var(--on-surface-variant);margin-top:14px;">
      <span>Suhu maks/min ${day===0?'hari ini':'hari itu'}: ${w.tmax!==null?Math.round(w.tmax):'-'}&deg;/${w.tmin!==null?Math.round(w.tmin):'-'}&deg;</span>
      <span>Prakiraan curah hujan: ${w.precipSum!==null&&w.precipSum!==undefined?w.precipSum.toFixed(1):'0.0'} mm</span>
    </div>
    ${catatanHariIni}
    <div class="section-eyebrow" style="margin-top:16px;">Catatan 7 Hari &middot; Curah Hujan (prakiraan BMKG per slot)</div>
    ${renderTrenMingguanCuaca(region)}
    <div style="text-align:center;font-size:10px;color:var(--on-surface-variant);margin-top:10px;">Sumber: ${WEATHER_SOURCE_LABEL}</div>
  `;
}

function renderTrenMingguanCuaca(region){
  const logs = WEATHER_LOG.filter(w=>w[region]).slice(-7);
  if(logs.length < 2) return `<div class="field-sub" style="margin-top:6px;">Belum cukup histori (data terkumpul tiap hari app dibuka)</div>`;
  const maxMm = Math.max(1, ...logs.map(l=>(l[region].precipSum!==undefined&&l[region].precipSum!==null)?l[region].precipSum:(l[region].rainMm||0)));
  const bars = logs.map(l=>{
    const mm = (l[region].precipSum!==undefined&&l[region].precipSum!==null)?l[region].precipSum:(l[region].rainMm||0);
    const tinggi = Math.max(4, Math.round((mm/maxMm)*50));
    const d = new Date(l.date+'T00:00:00');
    const dayLabel = d.getDate()+'/'+(d.getMonth()+1);
    return `<div style="flex:1;text-align:center;min-width:0;">
      <div style="height:50px;display:flex;align-items:flex-end;justify-content:center;">
        <div title="${mm.toFixed(1)} mm" style="width:65%;height:${tinggi}px;background:var(--primary);border-radius:3px 3px 0 0;"></div>
      </div>
      <div style="font-size:9px;color:var(--on-surface-variant);margin-top:3px;">${dayLabel}</div>
    </div>`;
  }).join('');
  return `<div style="display:flex;gap:4px;margin-top:8px;">${bars}</div>`;
}

