/* Author: NkosinathiM-ship */
/* ==========================================================================
   LOGIN / REGISTRATION PAGE LOGIC

   Contents
   1. Helpers
   2. Server authentication (Supabase)
   3. State
   4. Validation rules
   5. Validation functions
   6. Switching between Sign in and Register
   7. Live validation and password toggle
   8. Switching between views (form, success)
   9. Form submit
   10. Buttons: Sign out
   11. Profile builder (photo, skills, social links)
   12. Registration steps (3 parts)
   13. Theme switch (light / dark)
   14. Start
   ========================================================================== */

/* ==========================================================================
   1. HELPERS
   Short names for things we use all the time.
   ========================================================================== */

// $('#id')  -> finds ONE element
const $ = s => document.querySelector(s);

// $$('.class') -> finds ALL matching elements and returns a real array
const $$ = s => [...document.querySelectorAll(s)];

// Keeps the local account flow responsive to slower storage operations.
const wait = ms => new Promise(r => setTimeout(r, ms));


/* ==========================================================================
   2. SERVER AUTHENTICATION (Supabase Auth)
   Passwords are hashed (bcrypt, per-user salt) and checked ON THE SERVER. The server
   issues an expiring session token that can be revoked. Roles live in the database
   (public.profiles) and can only be changed by a super admin, never by this page.
   ========================================================================== */
const sb = window.portalAuth;                  // created in js/auth-client.js

// SUPER ADMIN ACCOUNT:
// This app intentionally has no Super Admin demo credentials or public role option.
// Create and verify a normal account, then set public.profiles.role = 'superadmin'
// in the Supabase SQL editor using that account's email. Sign out and sign in again;
// the super-admin role requires TOTP MFA and redirects to the Admin console.
const roleKey = r => r.toLowerCase().replace(/\s+/g, '');
const MFA_ROLES = ['superadmin', 'judge'];      // privileged roles that MUST use an authenticator app

// --- Courtesy brute-force delay (the REAL lockout is on the server, see the SQL hook) ---
const THROTTLE_KEY = 'portal-login-throttle';
function readThrottle(){
  try { return JSON.parse(localStorage.getItem(THROTTLE_KEY)) || {}; } catch { return {}; }
}
function throttleSecondsLeft(){
  return Math.max(0, Math.ceil(((readThrottle().until || 0) - Date.now()) / 1000));
}
function recordFailure(){
  const n = (readThrottle().n || 0) + 1;
  const until = n >= 5 ? Date.now() + Math.min(30 * 2 ** (n - 5), 900) * 1000 : 0;
  try { localStorage.setItem(THROTTLE_KEY, JSON.stringify({ n, until })); } catch {}
}
function clearFailures(){
  try { localStorage.removeItem(THROTTLE_KEY); } catch {}
}

// Create a new account. The server sends a verification email; there is NO session yet.
// The role sent here is only a REQUEST: the database trigger decides what is granted.
async function apiRegister(data){
  if (!sb) throw new Error('Auth is not configured');
  const cfg = window.PORTAL_SUPABASE || {};
  const confirmationUrl = cfg.confirmationUrl && !cfg.confirmationUrl.includes('YOUR-SITE-DOMAIN')
    ? cfg.confirmationUrl
    : new URL('index.html', window.location.origin + '/').href;
  const { error } = await sb.auth.signUp({
    email: data.email.trim().toLowerCase(),
    password: data.password,
    options: {
      emailRedirectTo: confirmationUrl,
      data: {
        name: data.name, team: data.team, job: data.job, org: data.org, about: data.about,
        skills: data.skills, links: data.links, requested_role: roleKey(data.role)
      }
    }
  });
  if (error) throw error;
  return { ok: true };
}

// Reads the signed-in person's own profile (role comes from the database).
async function fetchOwnProfile(){
  const { data: { user: authUser } } = await sb.auth.getUser();
  if (!authUser) return null;
  const { data, error } = await sb.from('profiles').select('*').eq('id', authUser.id).single();
  return error ? null : data;
}

// Sign in. Resolves { ok: true, profile } or { ok: false, reason? }.
async function apiLogin(data){
  if (!sb) return { ok: false };
  const { data: res, error } = await sb.auth.signInWithPassword({
    email: data.email.trim().toLowerCase(),
    password: data.password
  });
  if (error || !res || !res.session){
    // The server only reports "not verified" AFTER the password was correct.
    return { ok: false, reason: error && error.code === 'email_not_confirmed' ? 'unverified' : '' };
  }
  const profile = await fetchOwnProfile();
  // The role picked on the form must match the role the SERVER holds for this account.
  if (!profile || profile.role !== roleKey(data.role)){
    await sb.auth.signOut({ scope: 'local' });
    return { ok: false };
  }
  if (!(await satisfyMfa(profile.role))){
    await sb.auth.signOut({ scope: 'local' });
    return { ok: false, reason: 'mfa' };
  }
  return { ok: true, profile };
}

// Real MFA (TOTP authenticator app). Anyone who has set it up must pass it;
// roles in MFA_ROLES must set it up before they can continue.
async function satisfyMfa(role){
  const { data: factors } = await sb.auth.mfa.listFactors();
  const verified = ((factors && factors.totp) || [])[0];
  if (verified){
    const code = await askCode({
      title: 'Two-step verification',
      text: 'Enter the 6-digit code from your authenticator app.'
    });
    if (!code) return false;
    const { error } = await sb.auth.mfa.challengeAndVerify({ factorId: verified.id, code });
    return !error;
  }
  if (!MFA_ROLES.includes(role)) return true;

  const { data: enrol, error } = await sb.auth.mfa.enroll({ factorType: 'totp' });
  if (error || !enrol) return false;
  const code = await askCode({
    title: 'Set up two-step verification',
    text: 'Admin accounts need it. Scan the QR code with an authenticator app, or type the secret, then enter the 6-digit code.',
    qr: enrol.totp.qr_code,
    secret: enrol.totp.secret
  });
  const ok = code && !(await sb.auth.mfa.challengeAndVerify({ factorId: enrol.id, code })).error;
  if (!ok) await sb.auth.mfa.unenroll({ factorId: enrol.id });   // don't leave a half-set-up factor
  return !!ok;
}

// Small modal that asks for the 6-digit code. Built with textContent only (no innerHTML).
function askCode({ title, text, qr, secret }){
  return new Promise(resolve => {
    const d = document.createElement('dialog');
    d.style.cssText = 'max-width:340px;width:90%;padding:24px;border:0;border-radius:12px;background:#14213d;color:#fff;font:inherit';
    const h = document.createElement('h2'); h.textContent = title; h.style.cssText = 'margin:0 0 8px;font-size:1.2rem';
    const p = document.createElement('p');  p.textContent = text;  p.style.cssText = 'margin:0 0 12px;font-size:.9rem';
    d.append(h, p);
    if (qr){
      const img = document.createElement('img');
      img.src = qr; img.alt = 'QR code for your authenticator app';
      img.style.cssText = 'display:block;width:180px;height:180px;margin:0 auto 8px;background:#fff;border-radius:8px';
      d.append(img);
    }
    if (secret){
      const sc = document.createElement('p');
      sc.textContent = 'Secret: ' + secret;
      sc.style.cssText = 'margin:0 0 12px;font:.8rem monospace;word-break:break-all';
      d.append(sc);
    }
    const f = document.createElement('form');
    const input = document.createElement('input');
    input.type = 'text'; input.inputMode = 'numeric'; input.maxLength = 6;
    input.autocomplete = 'one-time-code'; input.setAttribute('aria-label', '6-digit code');
    input.style.cssText = 'width:100%;box-sizing:border-box;padding:10px;font-size:1.2rem;text-align:center;letter-spacing:.3em;border-radius:8px;border:0;color:#111;background:#fff';
    const row = document.createElement('div'); row.style.cssText = 'display:flex;gap:8px;margin-top:12px';
    const ok = document.createElement('button'); ok.type = 'submit'; ok.textContent = 'Verify';
    const no = document.createElement('button'); no.type = 'button'; no.textContent = 'Cancel';
    [ok, no].forEach(b => b.style.cssText = 'flex:1;padding:10px;border-radius:8px;border:0;font:inherit;cursor:pointer');
    row.append(ok, no); f.append(input, row); d.append(f);

    let settled = false;
    const finish = v => { if (settled) return; settled = true; d.close(); d.remove(); resolve(v); };
    f.addEventListener('submit', e => { e.preventDefault(); finish(/^\d{6}$/.test(input.value.trim()) ? input.value.trim() : null); });
    no.onclick = () => finish(null);
    d.addEventListener('cancel', e => { e.preventDefault(); finish(null); });   // Escape key
    document.body.append(d); d.showModal(); input.focus();
  });
}

/* ==========================================================================
   3. STATE
   Values the page remembers while it is open.
   ========================================================================== */
let mode = 'login';   // 'login' or 'register' (which tab is active)
let user = null;      // details of the person who just submitted the form
let skills = [];      // skills / tech stack tags chosen in the profile builder
let step = 1;         // which registration step is showing (1, 2 or 3)


/* ==========================================================================
   4. VALIDATION RULES
   One rule per field. Each rule receives the field's value and returns:
   - ''            if the value is fine
   - 'message...'  if there is a problem (this text is shown to the user)
   ========================================================================== */
// Builds a rule for an OPTIONAL social link.
// Empty is fine; otherwise it must be a real web address on the right site.
// hosts = allowed domains (e.g. ['linkedin.com']); null = any website.
const linkRule = (hosts, name) => v => {
  v = v.trim();
  if (!v) return '';
  if (/^http:/i.test(v)) return 'Only HTTPS links are allowed';
  try{
    const u = new URL(/^https:\/\//i.test(v) ? v : 'https://' + v);
    if (u.protocol !== 'https:') return 'Only HTTPS links are allowed';
    const host = u.hostname.replace(/^www\./, '');
    if (!host.includes('.')) return 'Enter a valid link';
    if (hosts && !hosts.some(h => host === h || host.endsWith('.' + h))){
      return 'Enter a valid ' + name + ' link';
    }
    return '';
  }catch{
    return 'Enter a valid link';
  }
};

// One password policy: 12+ characters with upper-case, lower-case and a number.
const passwordProblem = v => {
  if (v.length < 12) return 'Use at least 12 characters';
  if (!/[a-z]/.test(v) || !/[A-Z]/.test(v) || !/\d/.test(v)){
    return 'Include upper-case, lower-case and a number';
  }
  return '';
};

const rules = {
  fullname: v => v.trim() ? '' : 'Enter your full name',

  // Basic email shape: something@something.something
  email: v => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim())
    ? ''
    : 'Enter a valid email address, like name@company.com',

  job:   v => v.trim() ? '' : 'Enter your job title',
  org:   v => v.trim() ? '' : 'Enter your organisation',

  // Only asked when the role is Team (see needsTeam below)
  team:  v => v.trim() ? '' : 'Enter your team name',

  about: v => v.trim().length >= 10
    ? ''
    : 'Add a short description (at least 10 characters)',

  // Profile photo: required, must be an image under 2 MB
  photo: () => {
    const f = $('#photo').files[0];
    if (!f) return 'Add a profile photo';
    if (!f.type.startsWith('image/')) return 'Choose an image file (JPG, PNG or WebP)';
    if (f.size > 2 * 1024 * 1024) return 'Photo must be smaller than 2 MB';
    return '';
  },

  // Skills: uses the skills[] array (the hidden input is only a mirror of it)
  skills: () => skills.length ? '' : 'Add at least one skill or tool you use',

  // Social links: all optional
  linkedin: linkRule(['linkedin.com'], 'LinkedIn'),
  facebook: linkRule(['facebook.com', 'fb.com'], 'Facebook'),
  github:   linkRule(['github.com'], 'GitHub'),
  website:  linkRule(null, 'website'),

  // When signing in we only check it's filled in. When registering the password must
  // meet the one strong policy below (keep it in step with the Supabase Auth settings).
  pw: v => !v
    ? 'Enter your password'
    : (mode === 'register' ? passwordProblem(v) : ''),

  // Must match the first password box
  pw2: v => v === $('#pw').value ? '' : "Passwords don't match"
};

// Roles that must also give a team name.
// These must match the value="..." of the role radio buttons in index.html.
// To ask another role for a team name, add it here, e.g. ['Team', 'Mentor'].
const TEAM_ROLES = ['Team'];

// The role currently selected, or '' if none
const selectedRole = () => {
  const r = $('input[name=role]:checked');
  return r ? r.value : '';
};

// True when the team name question must be asked:
// registering AND the role is one of TEAM_ROLES
const needsTeam = () => mode === 'register' && TEAM_ROLES.includes(selectedRole());

// Which fields must be checked in each mode
const fieldsFor = () => {
  if (mode === 'login') return ['email', 'pw'];

  // Same order as on the page, so focus goes to the first problem from the top
  const fields = ['photo', 'fullname', 'email', 'job', 'org', 'about', 'skills',
                  'linkedin', 'facebook', 'github', 'website', 'pw', 'pw2'];
  if (needsTeam()) fields.splice(fields.indexOf('email') + 1, 0, 'team');   // team name sits under email
  return fields;
};


/* ==========================================================================
   5. VALIDATION FUNCTIONS
   ========================================================================== */

// Checks one field, shows or clears its error message, returns true if valid.
function check(id){
  const el  = $('#' + id);
  const msg = rules[id](el.value);

  // Show the message in the <p id="e-..."> under the field
  $('#e-' + id).textContent = msg;

  // aria-invalid turns the border red (CSS) and tells screen readers
  el.setAttribute('aria-invalid', msg ? 'true' : 'false');

  // Link the input to its error so screen readers read it out
  if (msg) el.setAttribute('aria-describedby', 'e-' + id);
  else     el.removeAttribute('aria-describedby');

  return !msg;
}

// Checks that one of the available roles is selected.
function checkRole(){
  const ok = !!$('input[name=role]:checked');
  $('#e-role').textContent = ok ? '' : 'Choose your role';
  return ok;
}


/* ==========================================================================
   6. SWITCHING BETWEEN SIGN IN AND REGISTER
   Changes tabs, headings, button text and which fields are visible.
   ========================================================================== */
function setMode(m){
  mode = m;
  const reg = m === 'register';

  // Slide the coloured panel (CSS reacts to data-mode) and swap its message
  $('#panel').dataset.mode = m;
  $('#ov-login').hidden    = reg;
  $('#ov-register').hidden = !reg;

  // Text that changes with the mode
  const orText = $('#or-text');
  if (orText) orText.textContent = reg ? 'or use your email for registration' : 'or use your account';
  $('#switch-q').textContent   = reg ? 'Already a member?' : 'New here?';
  $('#switch-btn').textContent = reg ? 'Sign in' : 'Create account';

  // Show registration-only fields (class "reg") only when registering
  $$('.reg').forEach(e => e.hidden = !reg);

  // Update the text
  $('#title').textContent    = reg ? 'Create account' : 'Sign in';
  $('#subtitle').textContent = reg
    ? 'Tell us who you are and set a password.'
    : 'Choose your role, then sign in.';
  $('#submit').textContent   = reg ? 'Create account' : 'Sign in';

  // Helps password managers: save a new password vs fill an existing one
  $('#pw').autocomplete = reg ? 'new-password' : 'current-password';

  // Clear every old error message and red border
  $$('.err').forEach(e => e.textContent = '');
  $$('[aria-invalid]').forEach(e => e.setAttribute('aria-invalid', 'false'));
  $('#form-err').textContent = '';
  $('#form-ok').textContent = '';

  // Show or hide the team name question for the current mode and role
  updateTeamField();

  // Start registration from step 1 again
  step = 1;
  updateSteps();
}

// Shows the "Team name" field only when needsTeam() is true
function updateTeamField(){
  const visible = needsTeam();
  $('#team-field').hidden = !visible;

  // When hidden, clear any leftover error so it doesn't reappear later
  if (!visible){
    $('#e-team').textContent = '';
    $('#team').setAttribute('aria-invalid', 'false');
  }

}

// Buttons on the coloured panel, and the link shown on small screens
$('#go-register').onclick = () => setMode('register');
$('#go-login').onclick    = () => setMode('login');
$('#switch-btn').onclick  = () => setMode(mode === 'login' ? 'register' : 'login');

// Social buttons: placeholder until you connect Facebook / Google / LinkedIn sign-in
$$('.soc').forEach(b => b.onclick = () => {
  $('#form-err').textContent = b.dataset.provider + " sign-in isn't connected yet. Please use your email for now.";
});


/* ==========================================================================
   7. LIVE VALIDATION AND PASSWORD TOGGLE
   ========================================================================== */
['team', 'fullname', 'email', 'job', 'org', 'about',
 'linkedin', 'facebook', 'github', 'website', 'pw', 'pw2'].forEach(id => {
  const el = $('#' + id);

  // When the user leaves a field, check it (skip fields hidden in this mode)
  el.addEventListener('blur', () => {
    if (!el.closest('[hidden]')) check(id);
  });

  // While typing, re-check only if the field already shows an error,
  // so the error disappears as soon as the problem is fixed
  el.addEventListener('input', () => {
    if (el.getAttribute('aria-invalid') === 'true') check(id);
  });
});

// When a role is picked: clear the "Choose your role" error,
// and show the Team name question if the role is in TEAM_ROLES
$$('input[name=role]').forEach(r => r.addEventListener('change', () => {
  checkRole();
  updateTeamField();
}));

// "Show password" checkbox: switches both password boxes between dots and text
$('#show').onchange = e => {
  $('#pw').type = $('#pw2').type = e.target.checked ? 'text' : 'password';
};


/* ==========================================================================
   8. SWITCHING BETWEEN VIEWS
   The tabs are only visible on the form view.
   ========================================================================== */
function show(view){
  ['auth', 'done'].forEach(v => $('#view-' + v).hidden = v !== view);
  $('#panel').classList.toggle('solo', view !== 'auth');
}


/* ==========================================================================
   9. FORM SUBMIT
   Runs when the user clicks "Sign in" or "Create account".
   Steps: validate -> check credentials -> establish the browser session.
   ========================================================================== */
$('#form').addEventListener('submit', async e => {
  e.preventDefault();               // stop the browser reloading the page

  // Registration steps 1 and 2: pressing Enter or the button means "Next"
  if (mode === 'register' && step < 3){ nextStep(); return; }
  $('#form-err').textContent = '';

  // If a skill was typed but "Add" wasn't pressed, add it now
  if (mode === 'register' && $('#skill-input').value.trim()) commitSkillInput();

  // --- Validate everything ---
  const roleOk  = checkRole();
  const results = fieldsFor().map(id => [id, check(id)]);
  const bad     = results.find(r => !r[1]);   // first invalid field, if any

  if (!roleOk || bad){
    // Registration: go back to the step that holds the problem
    if (mode === 'register') goToStep(roleOk ? STEP_OF[bad[0]] : 1);

    // Move focus to the first problem so the user can fix it
    // The skills field is a hidden input, so focus the visible skill text box instead
    (bad ? $(bad[0] === 'skills' ? '#skill-input' : '#' + bad[0]) : $('input[name=role]')).focus();
    return;
  }

  if (mode === 'login' && throttleSecondsLeft() > 0){
    $('#form-err').textContent = 'Too many attempts. Try again in ' + throttleSecondsLeft() + ' seconds.';
    return;
  }

  // --- Show a loading state on the button ---
  const btn   = $('#submit');
  const label = btn.textContent;
  btn.setAttribute('aria-busy', 'true');
  btn.textContent = 'Please wait…';
  btn.disabled = true;

  // --- Collect what the user entered ---
  user = {
    role:  $('input[name=role]:checked').value,
    team:  needsTeam() ? $('#team').value.trim() : '',   // '' when not a team role
    email: $('#email').value.trim(),
    name:  mode === 'register'
      ? $('#fullname').value.trim()
      : '',
    job:   mode === 'register' ? $('#job').value.trim() : '',   // professional title
    org:   mode === 'register' ? $('#org').value.trim() : '',   // organisation
    about: mode === 'register' ? $('#about').value.trim() : '',
    skills: mode === 'register' ? [...skills] : [],             // tech stack tags
    links:  mode === 'register' ? collectLinks() : {},          // social links
    photo:  mode === 'register' ? ($('#photo').files[0] || null) : null
  };
  // Temporary address of the chosen photo, used to show it on the success screen
  user.photoUrl = user.photo ? URL.createObjectURL(user.photo) : '';

  // --- Ask the server to check the account ---
  try{
    if (mode === 'register'){
      const needsApproval = ['Mentor', 'Judge', 'Super Admin'].includes(user.role);
      await apiRegister({ ...user, about: $('#about').value.trim(), password: $('#pw').value });
      // Same message whether or not the email was already registered (no account enumeration).
      $('#form').reset(); skills = []; renderSkills(); clearPhotoPreview();
      setMode('login');
      $('#form-ok').textContent = "If that email can be registered, we've sent a verification link. "
        + 'Verify your email, then sign in.'
        + (needsApproval ? ' Mentor, Judge and Super Admin access is approved by an organiser.' : '');
      return;
    }

    const res = await apiLogin({ ...user, password: $('#pw').value });
    if (!res.ok){
      recordFailure();
      $('#form-err').textContent =
          res.reason === 'unverified' ? 'Please verify your email address first. Check your inbox for the link.'
        : res.reason === 'mfa'        ? 'The verification code was not accepted. Sign in again to retry.'
        : 'Email or password is incorrect. Check them and try again.';
      return;
    }
    clearFailures();

    // Show what the SERVER says about this account.
    const p = res.profile;
    user.name = p.name || ''; user.team = p.team || ''; user.job = p.job || '';
    user.org = p.org || '';   user.skills = p.skills || []; user.links = p.links || {};
    $('#done-title').textContent = user.name
      ? 'Welcome, ' + user.name.split(' ')[0]
      : "You're in";
    $('#done-sub').textContent = user.email;
    $('#done-name').textContent = user.name;
    $('#done-job').textContent = user.job;
    $('#done-org').textContent = user.org;
    renderProfile();
    $('#done-role').textContent = user.role + (user.team ? ' · ' + user.team : '');
    show('done');
    window.location.assign('live-program.html');

  }catch(err){
    // Failure: show a message at the top of the form
    $('#form-err').textContent = mode === 'login'
      ? 'Email or password is incorrect. Check them and try again.'
      : (err && err.code === 'weak_password'
          ? 'That password is too weak. Use 12+ characters with upper-case, lower-case and a number.'
          : "We couldn't create your account. Try again in a moment.");

  }finally{
    // Always restore the button, whether it worked or not
    btn.removeAttribute('aria-busy');
    btn.textContent = mode === 'register' ? 'Create account' : 'Sign in';
    btn.disabled = false;
  }
});

/* ==========================================================================
   10. BUTTONS: SIGN OUT
   ========================================================================== */

// "Sign out" on the success screen clears everything and returns to sign in
$('#signout').onclick = async () => {
  try { if (sb) await sb.auth.signOut({ scope: 'local' }); } catch {}   // revoke on the server
  $('#form').reset();
  user = null;
  setMode('login');
  show('auth');
};


/* ==========================================================================
   11. PROFILE BUILDER
   Photo upload, skills / tech stack tags and social links.
   (Only shown on the New member tab.)
   ========================================================================== */

/* ---- Profile photo ---- */

// Puts the photo preview back to the empty person icon
function clearPhotoPreview(){
  $('#avatar').style.backgroundImage = '';
  $('#avatar').classList.remove('has-img');
  $('#photo-remove').hidden = true;
  $('#photo-btn').textContent = 'Choose photo';
}

// When a file is chosen: validate it, then show a round preview
$('#photo').addEventListener('change', () => {
  if (check('photo')){
    $('#avatar').style.backgroundImage = 'url("' + URL.createObjectURL($('#photo').files[0]) + '")';
    $('#avatar').classList.add('has-img');
    $('#photo-remove').hidden = false;
    $('#photo-btn').textContent = 'Change photo';
  }else{
    clearPhotoPreview();
  }
});

$('#photo-remove').onclick = () => {
  $('#photo').value = '';
  clearPhotoPreview();
  $('#e-photo').textContent = '';
  $('#photo').setAttribute('aria-invalid', 'false');
  $('#photo-btn').focus();
};


/* ---- Skills / tech stack tags ---- */
const SUGGESTED_SKILLS = ['JavaScript', 'Python', 'HTML', 'CSS', 'Java', 'React',
                          'Node.js', 'TypeScript', 'SQL', 'PHP', 'C#', 'Git'];
const MAX_SKILLS = 15;

// Case-insensitive "already added?" check
const hasSkill = name => skills.some(k => k.toLowerCase() === name.toLowerCase());

// Redraws the chosen tags and greys out suggestions that are already added.
// Tags are built with textContent (never innerHTML) so typed text can't inject HTML.
function renderSkills(){
  const list = $('#skill-list');
  list.replaceChildren();
  skills.forEach(name => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip';
    chip.textContent = name + ' ×';
    chip.setAttribute('aria-label', 'Remove ' + name);
    chip.onclick = () => removeSkill(name);
    list.appendChild(chip);
  });

  $('#skills').value = skills.join(',');          // hidden mirror, used by the form
  $$('#skill-suggest .chip').forEach(b => b.disabled = hasSkill(b.dataset.name));
}

function addSkill(raw){
  const name = raw.trim().replace(/\s+/g, ' ').slice(0, 30);
  if (!name || hasSkill(name)) return;

  if (skills.length >= MAX_SKILLS){
    $('#e-skills').textContent = 'You can add up to ' + MAX_SKILLS + ' skills';
    return;
  }
  skills.push(name);
  renderSkills();
  check('skills');                                // clears the "add at least one" error
}

function removeSkill(name){
  skills = skills.filter(k => k !== name);
  renderSkills();
  $('#skill-input').focus();
}

// Adds whatever is typed in the skill box, then empties it
function commitSkillInput(){
  addSkill($('#skill-input').value);
  $('#skill-input').value = '';
}

$('#skill-add').onclick = () => { commitSkillInput(); $('#skill-input').focus(); };

// Enter or comma adds the skill (and must not submit the whole form)
$('#skill-input').addEventListener('keydown', e => {
  if (e.key === 'Enter' || e.key === ','){
    e.preventDefault();
    commitSkillInput();
  }
});

// Build the suggestion buttons once
SUGGESTED_SKILLS.forEach(name => {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'chip';
  b.dataset.name = name;
  b.textContent = '+ ' + name;
  b.onclick = () => { addSkill(name); $('#skill-input').focus(); };
  $('#skill-suggest').appendChild(b);
});
renderSkills();


/* ---- Social links ---- */
const LINK_LABELS = { linkedin: 'LinkedIn', facebook: 'Facebook', github: 'GitHub', website: 'Website' };

// Returns only the links that were filled in, each as a full https:// address
function collectLinks(){
  const out = {};
  Object.keys(LINK_LABELS).forEach(id => {
    const v = $('#' + id).value.trim();
    if (!v) return;
    if (/^http:/i.test(v)) return;
    try {
      const u = new URL(/^https:\/\//i.test(v) ? v : 'https://' + v);
      if (u.protocol === 'https:') out[id] = u.href;
    } catch {}
  });
  return out;
}


/* ---- Success screen: fill in the profile card ---- */
function renderProfile(){
  // Photo
  const av = $('#done-avatar');
  av.hidden = !user.photoUrl;
  av.style.backgroundImage = user.photoUrl ? 'url("' + user.photoUrl + '")' : '';

  // Social links (open in a new tab)
  const links = $('#done-links');
  links.replaceChildren();
  Object.entries(user.links).forEach(([id, href]) => {
    const a = document.createElement('a');
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = LINK_LABELS[id];
    const li = document.createElement('li');
    li.appendChild(a);
    links.appendChild(li);
  });

  // Skills
  const box = $('#done-skills');
  box.replaceChildren();
  user.skills.forEach(name => {
    const chip = document.createElement('span');
    chip.className = 'chip';
    chip.textContent = name;
    box.appendChild(chip);
  });

  // Hide the whole card if there is nothing to show
  $('#profile').hidden = !(user.name || user.job || user.org || user.photoUrl || user.skills.length);
}


/* ---- Clearing the profile builder when the form is reset (Sign out) ---- */
function resetProfile(){
  skills = [];
  renderSkills();
  $('#skill-input').value = '';
  clearPhotoPreview();
}
// setTimeout lets the browser finish resetting the fields first
$('#form').addEventListener('reset', () => setTimeout(resetProfile, 0));

/* ==========================================================================
   12. REGISTRATION STEPS (3 PARTS)
   Create account is split into three short steps so the form isn't one long
   scroll. Elements in index.html carry data-step="1|2|3"; CSS shows only the
   current step. Sign in ignores steps.
     Step 1  About you : role, photo, full name, email
     Step 2  Your work : team name (Team only), job title, organisation, bio, skills
     Step 3  Finish    : social links, password
   ========================================================================== */

// Fields to check on each step ("Next" only moves on when these are valid)
const STEP_FIELDS = {
  1: () => ['photo', 'fullname', 'email'],
  2: () => (needsTeam() ? ['team'] : []).concat(['job', 'org', 'about', 'skills']),
  3: () => ['linkedin', 'facebook', 'github', 'website', 'pw', 'pw2']
};

// Which step each field lives on (used to jump back to a problem)
const STEP_OF = {
  photo: 1, fullname: 1, email: 1,
  team: 2, job: 2, org: 2, about: 2, skills: 2,
  linkedin: 3, facebook: 3, github: 3, website: 3, pw: 3, pw2: 3
};

const STEP_SUBTITLES = [
  'Tell us who you are.',
  'Tell us about your work.',
  'Add your links and set a password.'
];

// Updates everything that depends on the current step
function updateSteps(){
  const reg = mode === 'register';

  // CSS reads this attribute to show only the current step's fields
  $('#view-auth').dataset.current = step;

  // Buttons: Back (steps 2-3), Next (steps 1-2), Create account (step 3)
  $('#prev').hidden   = !(reg && step > 1);
  $('#next').hidden   = !(reg && step < 3);
  $('#submit').hidden = reg && step < 3;

  // Progress circles
  $$('#steps li').forEach(li => {
    const n = Number(li.dataset.n);
    li.classList.toggle('done', n < step);
    if (n === step) li.setAttribute('aria-current', 'step');
    else            li.removeAttribute('aria-current');
  });

  if (reg) $('#subtitle').textContent = STEP_SUBTITLES[step - 1];
}

function goToStep(n){
  step = n;
  updateSteps();
}

// Checks the given fields (and the role if asked).
// Returns true if all are fine; otherwise focuses the first problem and returns false.
function validateFields(ids, withRole){
  const roleOk = withRole ? checkRole() : true;
  const bad = ids.map(id => [id, check(id)]).find(r => !r[1]);
  if (roleOk && !bad) return true;

  (!roleOk
    ? $('input[name=role]')
    : $(bad[0] === 'skills' ? '#skill-input' : '#' + bad[0])
  ).focus();
  return false;
}

function nextStep(){
  // A skill typed but not yet added counts as added
  if (step === 2 && $('#skill-input').value.trim()) commitSkillInput();

  if (!validateFields(STEP_FIELDS[step](), step === 1)) return;

  goToStep(step + 1);
  window.scrollTo(0, 0);

  // Put the cursor in the first visible text box of the new step
  const first = $$('#form [data-step="' + step + '"] input.t, #form [data-step="' + step + '"] textarea')
    .find(el => el.offsetParent);
  if (first) first.focus();
}

$('#next').onclick = nextStep;
$('#prev').onclick = () => {
  goToStep(step - 1);
  window.scrollTo(0, 0);
};

/* ==========================================================================
   13. THEME SWITCH (LIGHT / DARK)
   The theme is stored on <html data-theme="light|dark"> and remembered in
   localStorage. A small script in <head> sets it before the page paints.
   ========================================================================== */
const themeBtn = $('#theme-toggle');

// Set the theme, update the switch for screen readers, and remember the choice
function applyTheme(theme){
  document.documentElement.dataset.theme = theme;
  themeBtn.setAttribute('aria-checked', theme === 'dark');
  $('#theme-text').textContent = theme === 'dark' ? 'Dark mode' : 'Light mode';
  try{ localStorage.setItem('theme', theme); }catch(e){}   // storage can be blocked
}

// On load, reflect whatever the <head> script chose
// (or fall back to the device setting if it did not run)
const startTheme = document.documentElement.dataset.theme ||
  (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
document.documentElement.dataset.theme = startTheme;
themeBtn.setAttribute('aria-checked', startTheme === 'dark');
$('#theme-text').textContent = startTheme === 'dark' ? 'Dark mode' : 'Light mode';

themeBtn.onclick = () => {
  applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
};

/* ==========================================================================
   14. START
   Set the page to Sign in mode when it first loads.
   ========================================================================== */
setMode('login');