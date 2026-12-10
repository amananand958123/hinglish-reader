const ids = ['provider', 'key', 'model', 'mix', 'glossary'];
const $ = (id) => document.getElementById(id);

chrome.storage.local.get({ provider: 'gemini', key: '', model: '', mix: 'balanced', glossary: '' })
  .then((v) => ids.forEach((id) => ($(id).value = v[id])));

const save = () => chrome.storage.local.set(Object.fromEntries(ids.map((id) => [id, $(id).value.trim()])));

$('save').onclick = async () => {
  await save();
  $('msg').textContent = 'Saved';
};

// Translates one sample sentence with the saved settings, so a bad key or model name shows up here.
$('test').onclick = async () => {
  await save();
  $('msg').textContent = 'Testing…';
  const res = await chrome.runtime.sendMessage({ type: 'test' });
  $('msg').textContent = res.error ? `Failed: ${res.error}` : `Works: ${res.items[0]?.text}`;
};
