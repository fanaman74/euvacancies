'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parsePost,
  parseDeadline,
  parseContract,
  parseLocation,
  fingerprintFor,
} = require('../src/parser');

test('deadline parsing keeps the source year and rolls forward when needed', () => {
  const postDate = new Date('2026-10-24T19:31:50Z');
  assert.equal(parseDeadline('26 October', postDate).date, '2026-10-26');
  assert.equal(parseDeadline('4 November (14:00 Ljubljana time)', postDate).date, '2026-11-04');
  assert.equal(parseDeadline('30 September 2026.', postDate).date, '2026-09-30');
  assert.equal(parseDeadline('5 January', new Date('2026-12-30T10:00:00Z')).date, '2027-01-05');
  assert.equal(parseDeadline('Open until filled', postDate).date, null);
});

test('contract and grade extraction handles contract agents, assistants and administrators', () => {
  const contractAgent = parseContract('Expert – Cloud Solutions (Contract Agent FG IV)', '', '');
  assert.equal(contractAgent.category, 'Contract Agents');
  assert.equal(contractAgent.contractType, 'Contract Agent');
  assert.equal(contractAgent.grade, 'FG IV');

  const assistant = parseContract('Operational Specialist (Assistant AST 4)', '', '');
  assert.equal(assistant.category, 'Assistants');
  assert.equal(assistant.contractType, 'Assistant');
  assert.equal(assistant.grade, 'AST 4');

  const temporary = parseContract('Administrative Assistant | TEMPORARY AGENT AST/SC 2 | ELA', '', '');
  assert.equal(temporary.category, 'Assistants');
  assert.equal(temporary.contractType, 'Temporary Agent');
  assert.equal(temporary.grade, 'AST/SC 2');

  const administrator = parseContract('IT Service Officer – Demand Management (AD 5 – AD 7)', '', '');
  assert.equal(administrator.category, 'Administrators');
  assert.equal(administrator.contractType, 'Administrator');
  assert.equal(administrator.grade, 'AD 5–7');
});

test('location parsing normalises city names and country codes', () => {
  assert.deepEqual(parseLocation('Copenhagen, Denmark', null), {
    city: 'Copenhagen',
    country: 'Denmark',
    code: 'DK',
  });
  assert.deepEqual(parseLocation('The Hague', null), {
    city: 'The Hague',
    country: 'Netherlands',
    code: 'NL',
  });
  assert.deepEqual(parseLocation('Frankfurt am Main', null), {
    city: 'Frankfurt',
    country: 'Germany',
    code: 'DE',
  });
});

test('roundup post is split into jobs with metadata, chips and apply links', () => {
  const html = `
    <p>Intro copy that should not become a vacancy.</p>
    <h2>Contract Agents (FG III – FG IV)</h2>
    <h3>🇩🇰 Expert – Cloud Solutions (Contract Agent FG IV)</h3>
    <p><strong>Agency:</strong> European Environment Agency (EEA)</p>
    <p><strong>Location:</strong> Copenhagen, Denmark</p>
    <p><strong>Deadline:</strong> 26 October</p>
    <p><strong>Indefinite Contract Possibility:</strong> ✅ Yes</p>
    <p>Single local: ~€4,750 | ~€5,290</p>
    <p>👉 <a href="https://jobs.eea.europa.eu/jobs/expert-cloud-solutions-141">View Details &amp; Apply at EEA</a></p>
    <h2>Assistants (AST 1 – AST 4)</h2>
    <h3>🇸🇰 Operational Specialist (Assistant AST 4)</h3>
    <p>Deadline: 30 October | Place of employment: Bratislava<br>Single local: ~EUR 3,710<br>Indefinite contract possibility: ✅<br>Apply: <a href="https://agencies-network.europa.eu/operational-specialist-elaast202610">Apply</a></p>
  `;
  const jobs = parsePost({
    id: 123,
    date: '2026-10-24T19:31:50',
    link: 'https://euemployment.eu/example/',
    title: { rendered: 'Example roundup' },
    content: { rendered: html },
  });

  assert.equal(jobs.length, 2);
  const [cloud, operational] = jobs;
  assert.equal(cloud.title, 'Expert – Cloud Solutions');
  assert.equal(cloud.agencyShort, 'EEA');
  assert.equal(cloud.locationCity, 'Copenhagen');
  assert.equal(cloud.countryCode, 'DK');
  assert.equal(cloud.deadlineDate, '2026-10-26');
  assert.equal(cloud.grade, 'FG IV');
  assert.equal(cloud.category, 'Contract Agents');
  assert.equal(cloud.indefiniteContract, true);
  assert.match(cloud.applyUrl, /jobs\.eea\.europa\.eu/);
  assert.match(cloud.salarySummary, /€4,750–€5,290/);

  assert.equal(operational.category, 'Assistants');
  assert.equal(operational.grade, 'AST 4');
  assert.equal(operational.locationCity, 'Bratislava');
  assert.equal(operational.countryCode, 'SK');
  assert.match(operational.applyUrl, /agencies-network\.europa\.eu/);
  assert.ok(operational.fingerprint);
  assert.ok(operational.contentHash);
});

test('fingerprints collapse a job repeated with a fuller duty-station label', () => {
  const base = {
    title: 'Expert on Consumer Protection',
    agency: 'European Insurance and Occupational Pensions Authority',
    locationCountry: 'Germany',
    grade: 'AD 6',
  };
  const short = fingerprintFor({ ...base, locationCity: 'Frankfurt' });
  const long = fingerprintFor({ ...base, locationCity: 'Frankfurt am Main' });
  assert.equal(short, long);
});

test('roundup headings are not treated as a single vacancy', () => {
  const titles = [
    '10 NEW EU institutions jobs with &#8216;no epso&#8217; 14/11/26',
    '09 NEW EU institutions VACANCIES with &#8216;no epso&#8217; 31/10/26',
    '11 NEW EU institutions jobs with &#8216;no epso&#8217; 07/11/26',
  ];
  for (const title of titles) {
    const post = { id: 42, date: '2026-11-14T12:00:00Z', link: 'https://euemployment.eu/roundup/', title: { rendered: title }, content: { rendered: '<p>Contract agent vacancies in Brussels. Deadline: 27 November 2026.</p>' } };
    assert.deepEqual(parsePost(post), []);
  }
});

test('wrapped WordPress blocks produce separate roles instead of a roundup record', () => {
  const post = { id: 43, date: '2026-11-14T12:00:00Z', link: 'https://euemployment.eu/roundup/', title: { rendered: '10 NEW EU institutions jobs with &#8216;no epso&#8217; 14/11/26' }, content: { rendered: `
    <div class="wp-block-group"><div class="wp-block-group__inner-container">
      <h2>Contract Agents</h2><div class="wp-block-columns"><div class="wp-block-column">
        <h3>🇧🇪 Policy Officer (Contract Agent FG IV)</h3><p>Agency: European Environment Agency (EEA)</p><p>Location: Brussels</p><p>Deadline: 27 November 2026</p><p><a href="https://example.org/jobs/policy">Apply</a></p>
      </div><div class="wp-block-column">
        <h3>🇳🇱 Research Officer (Contract Agent FG III)</h3><p>Agency: European Medicines Agency (EMA)</p><p>Location: Amsterdam</p><p>Deadline: 30 November 2026</p><p><a href="https://example.org/jobs/research">Apply</a></p>
      </div></div>
    </div></div>` } };
  const jobs = parsePost(post);
  assert.deepEqual(jobs.map((job) => job.title), ['Policy Officer', 'Research Officer']);
  assert.deepEqual(jobs.map((job) => job.locationCity), ['Brussels', 'Amsterdam']);
  assert.equal(jobs[0].sourcePostTitle, '10 NEW EU institutions jobs with ‘no epso’ 14/11/26');
});

test('a single vacancy title decodes entities without becoming a roundup', () => {
  const post = { id: 44, date: '2026-11-14T12:00:00Z', link: 'https://euemployment.eu/job/', title: { rendered: 'Policy &amp; Research Officer' }, content: { rendered: '<p>Contract agent vacancy in Brussels. Deadline 27 November 2026.</p>' } };
  assert.equal(parsePost(post)[0].title, 'Policy & Research Officer');
});

test('indefinite contract emoji markers are recognised', () => {
  const post = (marker) => ({
    id: 1,
    date: '2026-12-01T10:00:00Z',
    link: 'https://euemployment.eu/example/',
    title: { rendered: 'Roundup' },
    content: { rendered: `<h2>Contract Agents</h2><p><strong>🇩🇰 DATA OFFICER | Contract Agent FG IV | EEA</strong></p><p>Agency: EEA<br>Location: Copenhagen, Denmark<br>⏰ Deadline: ⏰ 10 January 2027<br>Indefinite Contract Possibility: ${marker}</p>` },
  });
  assert.equal(parsePost(post('❌'))[0].indefiniteContract, false);
  assert.equal(parsePost(post('✅'))[0].indefiniteContract, true);
  assert.equal(parsePost(post('✔️'))[0].indefiniteContract, true);
  assert.equal(parsePost(post('❌'))[0].deadlineDate, '2027-01-10');
  assert.equal(parsePost(post('❌'))[0].deadlineText, '10 January 2027');
});

const cardPost = (html) => ({
  id: 9,
  date: '2026-11-28T20:00:00Z',
  link: 'https://euemployment.eu/example/',
  title: { rendered: '12 NEW EU institutions jobs 28/11/26' },
  content: { rendered: html },
});

test('numbered card titles with a separate employer paragraph', () => {
  const [job] = parsePost(cardPost(`<div class="eu-vacancies"><h2>Contract agents</h2>
    <article class="vacancy-card"><h3 class="vacancy-title"><span>01</span> | 🇳🇱 Budget Officer | Contract Agent FG IV</h3>
    <p class="vacancy-employer">European Union Agency for Criminal Justice Cooperation (Eurojust)</p>
    <div class="vacancy-meta"><span>⏰ Deadline: 1 December</span>
    <span>📍 The Hague, Netherlands</span></div>
    <p class="contract-status yes">✅ Possibility of an indefinite contract</p>
    <a href="https://eurojust.tal.net/job">View vacancy and apply</a></article>
    <article class="vacancy-card"><h3 class="vacancy-title">02 | 🇵🇱 Officer | Contract Agent FG III</h3>
    <p class="vacancy-employer">European Border and Coast Guard Agency (Frontex)</p></article></div>`));
  assert.equal(job.title, 'Budget Officer');
  assert.equal(job.agencyShort, 'EUROJUST');
  assert.equal(job.agency, 'European Union Agency for Criminal Justice Cooperation');
  assert.equal(job.locationCity, 'The Hague');
  assert.equal(job.deadlineDate, '2026-12-01');
  assert.equal(job.indefiniteContract, true);
});

test('employer taken from a "Vacancy NN · Agency" label above the title', () => {
  const jobs = parsePost(cardPost(`<article><div>Vacancy 01 · European Banking Authority</div>
    <h3>Specialist in Payments and Digitisation</h3><p>Contract Agent FG IV · EBA</p>
    <div><div><strong>Deadline:</strong> 23 November 2026</div><div><strong>Location:</strong> Paris, France</div></div></article>
    <article><div>Vacancy 02 · Eurojust</div><h3>Budget Officer</h3><p>Contract Agent FG IV · Eurojust</p>
    <div><div><strong>Deadline:</strong> 1 December 2026</div></div></article>`));
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].agencyShort, 'EBA');
  assert.equal(jobs[1].agencyShort, 'EUROJUST');
  assert.equal(jobs[0].locationCity, 'Paris');
});

test('"01 🇮🇪 TITLE" cards with a bare institution line and "📍 Place:" labels', () => {
  const [first] = parsePost(cardPost(`<h2>Contract Agents (FG III–FG IV)</h2>
    <div><div><span>!!! Rare Vacancy !!!</span></div>
    <h3><span>01</span>
    🇮🇪 RESEARCH SUPPORT OFFICER <span>| Contract Agent FG IV</span></h3>
    <p>European Foundation for the Improvement of Living and Working Conditions (EUROFOUND)</p>
    <div><span>⏰ <strong>Deadline:</strong> 16 November</span>
    <span>📍 <strong>Location:</strong> Dublin</span></div></div>
    <div><h3>🇳🇱 1. HR Officer (Staff Matters) | Contract Agent FG IV</h3>
    <p><strong>Agency:</strong> EMA – European Medicines Agency<br><strong>📍 Place:</strong> Amsterdam, Netherlands<br>
    <strong>⏰ Deadline:</strong> 6 November 2026<br><strong>📄 Contract:</strong> Contract Agent FG IV | Indefinite possibility: ✅ Yes</p></div>`));
  assert.equal(first.title, 'Research Support Officer');
  assert.equal(first.agencyShort, 'EUROFOUND');
  assert.equal(first.locationCity, 'Dublin');
  const second = parsePost(cardPost(`<div><h3>🇳🇱 1. HR Officer (Staff Matters) | Contract Agent FG IV</h3>
    <p><strong>Agency:</strong> EMA – European Medicines Agency<br><strong>📍 Place:</strong> Amsterdam, Netherlands<br>
    <strong>⏰ Deadline:</strong> 6 November 2026<br><strong>📄 Contract:</strong> Contract Agent FG IV | Indefinite possibility: ✅ Yes</p></div>
    <div><h3>🇳🇱 2. Other Officer | Contract Agent FG IV</h3><p><strong>Agency:</strong> EMA</p></div>`))[0];
  assert.equal(second.title, 'HR Officer (Staff Matters)');
  assert.equal(second.agencyShort, 'EMA');
  assert.equal(second.locationCity, 'Amsterdam');
  assert.equal(second.indefiniteContract, true);
});
