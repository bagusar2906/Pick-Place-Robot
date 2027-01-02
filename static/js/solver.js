// Finds out with Gemini why a robot could not do its task, and does something about it, see server/solver.py. Runs in host.js.
// The AI only chooses. What the robots do then goes through the same planning and checks as everything else.
import { encode } from './question.js';
import { post } from './worker.js';

const MOST_STEPS = 5;       // things to try for one book
const MOST_CASES = 5;       // that the page shows
const PATIENCE = 180;       // s to wait for somebody to help
const LEANING = 0.25;       // m, at most, between the middles of two books of which one lies on the other's edge
const AGAIN = 600;          // s before it asks about the same book once more
const REST = 1800e3;        // ms without asking once a limit is reached
const AN_HOUR = { ms: 3600e3, requests: 30 };  // the limits of a free plan are soon used up

export class Solver {
  constructor(sim, team, questions) {
    Object.assign(this, { sim, team, questions });
    this.isOn = true;       // whether somebody wants this
    this.by = null;         // who can do it
    this.cases = [];        // for the page, the newest first: { title, trouble, state, steps: [{ wrong, does, evidence }] }
    this.plea = null;       // what a robot asks somebody for: { id, robot, please, evidence, answer }
    this.failed = new Map();  // book -> when it was given up
    this.asked = [];        // when Gemini was asked
    this.pausedUntil = 0;
    this.pleas = 0;
    fetch('/api/problem').then((response) => response.json()).then(({ by }) => { this.by = by; }).catch(() => {});
  }

  /** For the page. */
  get info() {
    return { isOn: this.isOn, cases: this.cases.map(({ title, trouble, state, steps }) => ({ title, trouble, state, steps })), plea: this.plea && { ...this.plea, answer: undefined } };
  }

  /** Whether it may be asked about book `id`. */
  canHelp(id) {
    const now = Date.now();
    this.asked = this.asked.filter((at) => now - at < AN_HOUR.ms);
    return this.isOn && this.by !== null && now > this.pausedUntil && this.asked.length < AN_HOUR.requests && !(this.sim.time - this.failed.get(id) < AGAIN);
  }

  /** The room is as in the beginning again. */
  reset() {
    this.cases.length = 0;
    this.failed.clear();
  }

  /** Begins with book `id`, which was to go `to` somewhere. */
  open(id, to, error) {
    const { team } = this, found = { id, to, title: `${team.bookOf(id).title} (${team.nameOf(id)})`, trouble: error.message, state: 'open', steps: [], tried: [] };
    this.cases.unshift(found);
    this.cases.splice(MOST_CASES);
    return found;
  }

  close(found, state) {
    found.state = state;
    if (state === 'solved') this.failed.delete(found.id);
    else if (state === 'failed') this.failed.set(found.id, this.sim.time);
  }

  /** What `worker` has seen of this: the last pictures of its gripper's camera, and what the one on its base sees now. */
  async pictures(worker) {
    const { questions } = this, pictures = [];
    for (const { shows, picture, reads } of worker.glimpses) pictures.push({ shows: `${shows}, just before this failed`, reads: questions.wordsFor(reads), data: await encode(await picture) });
    const at = worker.place ? `at the ${questions.titleOf(worker.place)}` : 'on its way';
    pictures.push({ shows: `base camera of robot ${worker.number}, ${at}, right now`, data: await encode(await worker.cameras.base.photograph()) });
    return pictures;
  }

  /**
   * Asks what to do about the `error` of `worker`, and does it. Resolves to "again" if the robot should try again, or to null if nothing helps.
   * Throws only if the server fails.
   */
  async help(worker, found, error) {
    const { team, questions } = this;
    let trouble = error.message;
    while (found.steps.length < MOST_STEPS && !worker.stopped) {
      worker.say('Looking at what went wrong…');
      const before = questions.books();
      const task = `Take ${team.bookOf(found.id).title}, ${team.nameOf(found.id)}, id ${found.id}, to ${found.to === 'racks' ? 'a rack' : found.to === 'table' ? 'a table' : `the ${found.to}`}.`;
      let step;
      try {
        this.asked.push(Date.now());
        step = await team.unlessStopped(post('/api/problem', { task, trouble, tried: found.tried, books: before, facts: questions.facts([], []), pictures: await this.pictures(worker) }));
      } catch (e) {
        if (/limit|key/.test(e.message)) this.pausedUntil = Date.now() + REST;
        found.steps.push({ wrong: e.message, does: 'Going on without AI.', evidence: [] });
        return null;
      }
      if (!step || worker.stopped) return null;
      const shown = { wrong: step.wrong, evidence: step.evidence, does: this.describe(step) };
      found.steps.push(shown);
      if (step.do === 'give_up') return null;
      let went;
      try {
        went = await this.act(worker, found, step);
      } catch (e) {
        if (worker.machine.held) throw e;
        went = { said: `That failed: ${e.message}` };
      }
      if (worker.stopped) return null;
      shown.went = went.said;
      found.tried.push(`You saw: ${step.wrong} ${shown.does} ${went.said}`.slice(0, 700));
      if (went.isOver) return null;
      if (went.again) return 'again';
      trouble = went.said;
    }
    return null;
  }

  describe({ do: what, book, place, please }) {
    const { team } = this;
    return {
      set_aside: () => `Sets ${team.bookOf(book)?.title} aside, then tries again.`,
      look_at: () => `Looks at the ${this.questions.titleOf(place)} and corrects the list.`,
      search_tables: () => 'Looks at all tables, and under the books there.',
      try_again: () => 'Tries again.',
      ask_person: () => `Asks for help: ${please}`,
      give_up: () => 'Leaves it where it is.',
    }[what]();
  }

  /** Does a step. Resolves to { said, again, isOver }: how it went, whether the robot can try again, and whether this is the end of it. */
  async act(worker, found, { do: what, book, place, please, help, evidence }) {
    const { team } = this, { id } = found;
    if (what === 'set_aside') {
      const name = team.bookOf(book).title;
      if (book === id) return { said: 'That is the very book that it cannot take.' };
      if (!team.tabled.get(book)?.seen) return { said: `${name} is not on a table in sight.` };
      const { table } = team.tabled.get(book), other = team.cell.tables.find((at) => at.name !== table && !team.cell.isForReading(at.name)).name;
      const [low, high] = [book, id].map((one) => team.tabled.get(one)?.seen);
      if (high && Math.hypot(low.position[0] - high.position[0], low.position[1] - high.position[1]) < LEANING) worker.leaning = id;
      let where;
      try {
        where = await worker.moveOnce(book, worker.freeSlots('').length ? 'racks' : other, { rack: '', dig: false });
      } finally {
        worker.leaning = null;
      }
      return where === null ? { said: '', isOver: true } : { said: `${name} is now in the ${where}.`, again: true };
    }
    if (what === 'look_at') {
      const before = team.rackOf(id), was = team.slotWith(id);
      worker.isFresh = false;
      if (!await worker.checkRack(place)) return { said: '', isOver: true };
      const slot = team.slotWith(id), isSeen = team.tabled.get(id)?.seen?.on_table;
      if (slot === undefined && !isSeen) return { said: `${team.bookOf(id).title} is not in sight there.` };
      const where = slot === undefined ? team.rackOf(id) : `${team.rackOf(id)} rack, shelf ${team.cell.slots[slot].shelf}`;
      const isNew = slot !== was || team.rackOf(id) !== before;
      return { said: isNew ? `Found it in the ${where}.` : `The list still has it in the ${where}.`, again: true };
    }
    if (what === 'search_tables') return { said: 'It looks again, this time everywhere.', again: true, everywhere: found.everywhere = true };
    if (what === 'try_again') return { said: 'It tried again.', again: true };
    if (!await worker.fold()) return { said: '', isOver: true };
    const answer = await this.askPerson(worker, please, evidence);
    worker.isFresh = false;
    if (!answer) return { said: answer === null ? 'Nobody came.' : 'Somebody said to leave it.', isOver: true };
    let done = '';  // where the robot is, or else where the book should be
    for (const table of [worker.place, team.rackOf(id)]) done ||= this.sim.lendHand(help, table, team.bookOf(id));
    await worker.pause(1.5);  // until all has come to rest
    return { said: done ? `Somebody ${done}.` : 'Somebody says it is done.', again: true };
  }

  /** Waits for somebody to help. Resolves to true, to false if they do not want to, or to null if nobody answers. */
  async askPerson(worker, please, evidence) {
    while (this.plea) if (!await worker.pause()) return null;  // the other robot asks for something
    const plea = this.plea = { id: ++this.pleas, robot: worker.number, please, evidence, answer: null }, began = this.sim.time;
    try {
      while (plea.answer === null && this.sim.time - began < PATIENCE) {
        worker.say('Waiting for somebody to help…');
        if (!await worker.pause()) return null;
      }
      return plea.answer;
    } finally {
      this.plea = null;
    }
  }

  /** Somebody answers a robot. */
  answer(id, isDone) { if (this.plea?.id === id) this.plea.answer = isDone; }
}
