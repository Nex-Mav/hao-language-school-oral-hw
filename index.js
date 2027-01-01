const { neon } = require('@neondatabase/serverless');
const sdk = require('microsoft-cognitiveservices-speech-sdk');
const crypto = require('crypto');
const express = require('express');
const html = require('fs').readFileSync(require('path').join(__dirname, 'index.html'), 'utf8');
const PASS = 75;
let sql, ready;

async function init() {
  sql = neon(process.env.DATABASE_URL);
  await sql`create table if not exists classes(id serial primary key, level text not null, timing text not null)`;
  await sql`create table if not exists students(id serial primary key, class_id int not null references classes on delete cascade, last text not null, first text not null)`;
  await sql`create table if not exists homework(id serial primary key, class_id int not null references classes on delete cascade, student_id int references students on delete cascade, week date not null, term text not null, passage text not null, notes text)`;
  await sql`create table if not exists recordings(id serial primary key, student_id int not null references students on delete cascade, homework_id int not null references homework on delete cascade, score int not null, audio bytea not null, created timestamptz default now())`;
}
const mac = s => crypto.createHmac('sha256', '1d40fd2b648f372cd1dc96cf057b79c453bb6b85f651356d7ac5f6033c4a0436').update(s).digest('base64url');
const token = o => { const p = Buffer.from(JSON.stringify({ ...o, exp: Date.now() + 288e5 })).toString('base64url'); return p + '.' + mac(p); };
function session(req) {
  const t = /(?:^|; )s=([^;]+)/.exec(req.headers.cookie || '')?.[1];
  if (!t) return {};
  const [p, m] = t.split('.');
  if (m !== mac(p)) return {};
  const o = JSON.parse(Buffer.from(p, 'base64url'));
  return o.exp > Date.now() ? o : {};
}

// Score = accuracy of characters read in order, over ALL characters, so skipped text loses marks
function grade(pcm, text) {
  return new Promise((resolve, reject) => {
    const cfg = sdk.SpeechConfig.fromSubscription(process.env.AZURE_SPEECH_KEY, process.env.AZURE_SPEECH_REGION);
    cfg.speechRecognitionLanguage = 'zh-CN';
    const stream = sdk.AudioInputStream.createPushStream();
    const rec = new sdk.SpeechRecognizer(cfg, sdk.AudioConfig.fromStreamInput(stream));
    new sdk.PronunciationAssessmentConfig(text, sdk.PronunciationAssessmentGradingSystem.HundredMark,
      sdk.PronunciationAssessmentGranularity.Word, false).applyTo(rec);
    const heard = [];
    const done = err => {
      rec.close();
      if (err) return reject(new Error(err));
      const ref = [...text.replace(/[^\p{L}\p{N}]/gu, '')];
      let row = Array(ref.length + 1).fill(0);
      for (const [ch, acc] of heard) {
        const next = row.slice();
        for (let i = 1; i <= ref.length; i++)
          next[i] = Math.max(row[i], next[i - 1], ref[i - 1] === ch ? row[i - 1] + acc : 0);
        row = next;
      }
      resolve(Math.min(100, Math.round(row[ref.length] / (ref.length || 1))));
    };
    rec.recognized = (_, e) => {
      if (e.result.reason !== sdk.ResultReason.RecognizedSpeech) return;
      for (const w of sdk.PronunciationAssessmentResult.fromResult(e.result).detailResult.Words || [])
        for (const ch of w.Word) heard.push([ch, w.PronunciationAssessment.AccuracyScore]);
    };
    rec.canceled = (_, e) => { if (e.reason === sdk.CancellationReason.Error) done(e.errorDetails); };
    rec.sessionStopped = () => done();
    rec.startContinuousRecognitionAsync(() => {}, done);
    stream.write(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.length));
    stream.close();
  });
}

const handler = async (req, res) => {
  try {
    const missing = ['DATABASE_URL'].filter(k => !process.env[k]);
    if (missing.length) return res.status(500).json({ error: 'Setup incomplete. Add ' + missing.join(' and ') + ' in Vercel, then redeploy.' });
    await (ready ||= init().catch(e => { ready = null; throw e; }));
    const a = req.query.a, b = req.body || {}, s = session(req);
    const send = (d, c = 200) => res.status(c).json(d);
    const login = o => { res.setHeader('Set-Cookie', `s=${token(o)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=28800`); send({ ok: 1 }); };

    if (a === 'logout') { res.setHeader('Set-Cookie', 's=; Max-Age=0; Path=/; HttpOnly; Secure'); return send({ ok: 1 }); }
    if (a === 'classes') return send(await sql`select * from classes order by level, timing`);
    if (a === 'teacherLogin') return String(b.password || '').replace(/\s/g, '') === '92295011' ? login({ teacher: 1 }) : send({ error: 'Wrong password' }, 401);
    if (a === 'studentLogin') {
      const [x] = await sql`select id from students where class_id=${b.class_id} and lower(replace(last||first,' ',''))=lower(${String(b.name || '').replace(/\s/g, '')})`;
      return x ? login({ student: x.id }) : send({ error: 'Name not found in this class. Check with your teacher.' }, 401);
    }
    if (a === 'audio') {
      if (!s.teacher) return send({ error: 'Log in' }, 401);
      const [x] = await sql`select encode(audio,'base64') as d from recordings where id=${req.query.id}`;
      if (!x) return send({ error: 'Not found' }, 404);
      res.setHeader('Content-Type', 'audio/wav');
      return res.send(Buffer.from(x.d, 'base64'));
    }

    if (s.student) {
      const id = s.student;
      if (a === 'me') {
        const [me] = await sql`select s.*, c.level, c.timing from students s join classes c on c.id=s.class_id where s.id=${id}`;
        if (!me) return send({ error: 'Log in' }, 401);
        const homework = await sql`select h.id, h.term, h.passage, h.notes, h.student_id,
          (select count(*)::int from recordings r where r.homework_id=h.id and r.student_id=${id} and r.score>=${PASS}) as passed
          from homework h where h.class_id=${me.class_id} and (h.student_id is null or h.student_id=${id})
          and h.week=date_trunc('week', now() at time zone 'Asia/Singapore')::date order by h.id`;
        return send({ me, homework });
      }
      if (a === 'submit') {
        const [h] = await sql`select h.* from homework h join students s on s.class_id=h.class_id where s.id=${id} and h.id=${b.homework_id} and (h.student_id is null or h.student_id=s.id)`;
        const wav = Buffer.from(b.audio || '', 'base64');
        if (!h || wav.length < 16044) return send({ error: 'Recording too short or homework not found' }, 400);
        const score = await grade(wav.subarray(44), h.passage);
        await sql`insert into recordings(student_id,homework_id,score,audio) values(${id},${h.id},${score},decode(${b.audio},'base64'))`;
        return send({ score, pass: score >= PASS });
      }
    }

    if (!s.teacher) return send({ error: 'Log in' }, 401);
    if (a === 'data') return send({
      classes: await sql`select * from classes order by level, timing`,
      students: await sql`select * from students order by last, first`,
      homework: await sql`select *, to_char(week,'YYYY-MM-DD') as week from homework order by id desc`,
      recordings: await sql`select r.id, r.score, r.created, s.class_id, s.last, s.first, h.term from recordings r join students s on s.id=r.student_id join homework h on h.id=r.homework_id order by r.id desc limit 300`
    });
    if (a === 'addClass') await sql`insert into classes(level,timing) values(${b.level},${b.timing})`;
    else if (a === 'editClass') await sql`update classes set level=${b.level}, timing=${b.timing} where id=${b.id}`;
    else if (a === 'delClass') await sql`delete from classes where id=${b.id}`;
    else if (a === 'addStudent') await sql`insert into students(class_id,last,first) values(${b.class_id},${b.last.trim()},${b.first.trim()})`;
    else if (a === 'delStudent') await sql`delete from students where id=${b.id}`;
    else if (a === 'addHomework') await sql`insert into homework(class_id,student_id,week,term,passage,notes) values(${b.class_id},${b.student_id || null},date_trunc('week',${b.week}::date)::date,${b.term},${b.passage},${b.notes})`;
    else if (a === 'delHomework') await sql`delete from homework where id=${b.id}`;
    else return send({ error: 'Unknown action' }, 404);
    send({ ok: 1 });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
};

const app = express();
app.all('/api', express.json({ limit: '4.5mb' }), handler);
app.get(['/', '/homework', '/teachers'], (req, res) => res.type('html').send(html));
module.exports = app;
