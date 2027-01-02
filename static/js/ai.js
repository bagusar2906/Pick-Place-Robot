// Shows when AI is at work, and what comes from it. See server/activity.py, which knows.
const $ = (id) => document.getElementById(id);
const SPARK = '✦';

/** Which AI there is, and what it does right now. */
export function showAi({ helper, eyes, uses }) {
  $('ai').hidden = !uses.length;
  $('ai').replaceChildren(...uses.map(({ who, what, isHere }) => {
    const line = document.createElement('div');
    line.innerHTML = '<b></b><span></span><small></small>';
    line.children[0].textContent = `${SPARK} ${who}`;
    line.children[1].textContent = what;
    line.children[2].textContent = isHere ? 'on this computer' : 'online service';
    return line;
  }));
  for (const badge of document.querySelectorAll('.ai-badge')) badge.classList.toggle('busy', uses.some(({ who }) => who === badge.dataset.who));
  if (helper === undefined) return;
  for (const badge of document.querySelectorAll('.ai-badge')) {
    const isForEyes = badge.dataset.helper === 'sees', name = isForEyes ? eyes : helper?.name;
    badge.dataset.who = name ?? '';
    badge.classList.toggle('off', !name);
    badge.textContent = name ? `${SPARK} ${name}` : isForEyes ? 'needs Gemini' : 'no AI';
    badge.title = !name ? 'This AI is not set up. See the README.'
      : isForEyes ? `${name} gets your question, the list of books and the pictures of the cameras.`
        : `Simple requests need no AI. Others go to ${name}, with the list of books.`;
  }
  $('question').disabled = $('send-question').disabled = !eyes;
}

/** Says under a text where it comes from: `by` is the name of an AI, "rules" or nothing. */
export function showBy(element, by) {
  element.hidden = !by;
  const names = { gemini: 'Gemini', openai: 'OpenAI', ollama: 'Ollama', claude: 'Claude' };
  const text = by === 'rules' ? 'Understood without AI' : by ? `${SPARK} Led by ${names[by] ?? by}` : '';
  element.classList.toggle('plain', by === 'rules');
  if (element.textContent !== text) element.textContent = text;
}

/** A picture that shows what an AI says, with boxes around it. */
function figureOf({ picture, taken, marks }) {
  const figure = document.createElement('figure'), link = document.createElement('a'), image = document.createElement('img'), caption = document.createElement('figcaption');
  Object.assign(link, { href: `/api/question/pictures/${picture}`, target: '_blank', title: 'Open the whole picture' });
  Object.assign(image, { src: link.href, alt: marks.map(({ shows }) => shows).filter(Boolean).join(', ') || taken });
  image.addEventListener('error', () => figure.remove());  // the server has started again since
  link.append(image);
  for (const { shows, box: area } of marks) {
    if (!area) continue;
    const [left, top, right, bottom] = area.map((v) => v * 100), mark = document.createElement('i');
    mark.title = shows;
    Object.assign(mark.style, { left: `${left}%`, top: `${top}%`, width: `${right - left}%`, height: `${bottom - top}%` });
    link.append(mark);
  }
  caption.textContent = taken[0].toUpperCase() + taken.slice(1);
  figure.append(link, caption);
  return figure;
}

let shown = '';
/** The last question and its answer. */
export function showAnswer(question) {
  const key = JSON.stringify(question ?? null);
  if (key === shown) return;
  shown = key;
  const box = $('answer');
  box.hidden = !question;
  if (!question) return;
  const { text, doing, answer, evidence = [], by, trouble } = question;
  $('send-question').textContent = doing ? 'Wait…' : 'Ask';
  box.classList.toggle('busy', Boolean(doing));
  box.classList.toggle('bad', Boolean(trouble));
  box.querySelector('.asked').textContent = `“${text}”`;
  box.querySelector('.text').textContent = doing ?? trouble ?? answer;
  box.querySelector('.evidence').replaceChildren(...evidence.map(figureOf));
  const source = box.querySelector('.ai-by');
  source.hidden = !answer;
  source.textContent = answer ? `${SPARK} Answered by ${by}${evidence.length ? '' : ', without a picture to show for it'}. It can be wrong.` : '';
}

const STATES = { open: '', solved: 'Solved.', failed: 'Not solved.', stopped: 'Stopped.' };
let solved = '', pleaded = '';
/** What went wrong lately, what an AI saw there, and what the robots did about it. `answer(plea, isDone)` is called if somebody answers a robot that asks for help. */
export function showSolving({ isOn, cases, plea }, answer) {
  if (document.activeElement !== $('solving')) $('solving').checked = isOn;
  const key = JSON.stringify(cases), asks = JSON.stringify(plea);
  if (key !== solved) {
    solved = key;
    $('cases').replaceChildren(...cases.map(({ title, trouble, state, steps }, i) => {
      const item = document.createElement('li'), add = (name, text) => item.append(Object.assign(document.createElement('p'), { className: name, textContent: text }));
      item.className = state;
      add('title', title);
      add('hint', trouble);
      for (const { wrong, does, went, evidence } of steps) {
        add('wrong', `${SPARK} ${wrong}`);
        if (i === 0) item.append(...evidence.map(figureOf));
        add('does', `${does}${went ? ` ${went}` : ''}`);
      }
      if (STATES[state]) add('end', STATES[state]);
      return item;
    }));
  }
  if (asks === pleaded) return;
  pleaded = asks;
  $('plea').hidden = !plea;
  if (!plea) return;
  $('plea').querySelector('strong').textContent = `Robot ${plea.robot} asks for help`;
  $('plea').querySelector('p').textContent = plea.please;
  $('plea').querySelector('.evidence').replaceChildren(...plea.evidence.map(figureOf));
  $('plea-done').onclick = () => answer(plea.id, true);
  $('plea-skip').onclick = () => answer(plea.id, false);
}
