// Runs the room, in a browser without a window that the server starts, see server/room.py. The pages that people open only show it, see main.js.
import { loadCell } from './cell.js';
import { CAMERAS, Reporter, connect } from './live.js';
import { Questions } from './question.js';
import { Solver } from './solver.js';
import { PAINT, furnish } from './room.js';
import { fits, keepState, loadState, restoreRoom, saveRoom } from './state.js';
import { createViewer } from './viewer.js';

const WATCHED = 3000;  // ms for which a camera goes on taking pictures after a page asked for them
const query = new URLSearchParams(location.search);

let link = null;
const report = (text) => link?.send({ type: 'log', text: String(text).slice(0, 2000) });
window.addEventListener('error', ({ error, message }) => report(error?.stack ?? message));
window.addEventListener('unhandledrejection', ({ reason }) => report(reason?.stack ?? reason));

async function main() {
  const viewer = createViewer(document.getElementById('view'), { eye: [3.6, -2.8, 8.6], target: [-3.6, -0.3, 0.3], extent: 5, light: [1.1, -0.5, 1.7] });
  const { room } = await loadState();
  const count = Math.min(Math.max(Number(query.get('robots')) || room?.robots?.length || PAINT.length, 1), PAINT.length);
  const cell = await loadCell(room);
  let status = ['Ready.', false], told = '', toldBy = '';
  const setStatus = (text, bad = false) => { status = [text, Boolean(bad)]; };
  const { sim, team } = await furnish(viewer, cell, count, () => new OffscreenCanvas(1, 1), { say: setStatus, tell: (text, by = '') => { [told, toldBy] = [text, by]; } });
  const questions = new Questions(sim, team);
  team.solver = new Solver(sim, team, questions);
  const reporter = new Reporter(sim, team);
  const nameOf = (worker) => team.titleOf(worker).replace('The', 'the');
  const thingWith = (id) => sim.floor.things.find((thing) => thing.id === id);

  const pushes = new Set();  // robots that get a push once they drive. With its arm in a rack, one would break something
  function push(worker) {
    pushes.delete(worker);
    worker.machine.push();
    setStatus(`Somebody pushed ${nameOf(worker)}. It does not know that yet.`);
  }

  const watched = {};  // robot and camera -> when a page last asked for its pictures
  const isWatched = (robot, name) => performance.now() - (watched[robot + name] ?? -Infinity) < WATCHED;
  team.workers.forEach(({ cameras }, robot) => CAMERAS.forEach((name, i) => {
    const camera = cameras[name];
    camera.onPicture = async () => {
      if (!isWatched(robot, name)) return;
      const picture = new Uint8Array(await (await camera.canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 })).arrayBuffer());
      const message = new Uint8Array(picture.length + 2);
      message.set([robot, i]);
      message.set(picture, 2);
      link.send(message.buffer);
    };
  }));

  const introduce = () => {
    link.send({ type: 'room', map: cell.mark, racks: cell.realSides, robots: count });
    reporter.startAfresh();
  };

  /** What a page can ask for. */
  const commands = {
    hello: introduce,
    left: () => sim.floor.things.forEach((thing) => { thing.grabbed = false; }),
    watch: ({ robot, cameras }) => { for (const name of cameras) watched[robot + name] = performance.now(); },
    robots({ count: wanted }) {
      if (wanted === count) return;
      query.set('robots', wanted);
      location.search = query;
    },
    select: ({ robot }) => team.select(team.workers[robot]),
    choose: ({ rack, table, isPiling }) => Object.assign(team, { rack, table, isPiling }),
    run: ({ kind, args, name }) => team.run(kind, args, name),
    question: ({ text }) => questions.ask(text),
    solving: ({ isOn }) => { team.solver.isOn = isOn; },
    helped: ({ plea, isDone }) => team.solver.answer(plea, isDone),
    send: ({ book, to, rack }) => team.send(book, to, rack),
    cancel({ book }) {
      team.library.drop(book);
      team.cancel(book);
    },
    library: ({ open }) => (open ? team.library.open() : team.library.close()),
    stop: () => team.stop(),
    reset: () => team.byHand(() => {
      team.reset();
      told = '';
      setStatus('Ready.');
    }),
    jog: ({ robot, joint, angle }) => team.byHand(() => {
      if (team.workers[robot].machine.jog(joint, angle)) setStatus('Moving the arm by hand.');
      else setStatus('That would push the arm into something.', true);
    }, team.workers[robot]),
    gripper({ robot }) {
      const worker = team.workers[robot], { machine } = worker, closed = machine.gripperClosed, letsGo = machine.held && machine.sucking;
      team.byHand(() => (letsGo ? machine.setSuction(false) : machine.setGripper(!closed)), worker);
    },
    push({ robot }) {
      const worker = team.workers[robot];
      if (team.busy) pushes.add(worker);
      else if (worker.isHome()) push(worker);
      else setStatus('Fold the arm first, with Go home.', true);
    },
    book: ({ book, x, y, turn }) => sim.moveBook(team.bookOf(book), { x, y, turn }),
    thing({ thing: id, x, y, grabbed }) {
      const thing = thingWith(id);
      if (!thing) return;
      thing.grabbed = grabbed;
      if (x !== undefined) sim.floor.place(thing, x, y);
    },
    box() {
      if (!sim.floor.addBox()) setStatus('There is no room for another box. Drag one of them, or clear the floor.', true);
    },
    person() {
      if (sim.floor.person) sim.floor.remove(sim.floor.person);
      else sim.floor.addPerson();
    },
    clear: () => sim.floor.clear(),
    peel() {
      const names = sim.peel().map(({ title }) => title);
      setStatus(names.length ? `Somebody peeled the tags off ${names.join(', ')}. The robots now have to know them by their spines.` : 'No tags are left.');
    },
    relabel: () => { for (const book of sim.books) book.isPeeled = false; },
  };

  let jobs = [];
  if (fits(room, cell.mark, count)) {
    try {
      restoreRoom(room, sim, team);
      jobs = room.jobs ?? [];
    } catch (e) {
      console.error('The saved room cannot be restored:', e);
      report(e.stack);
      team.reset();
    }
  }

  // Without the server there is nothing to do here. It starts another one of these when it is back.
  link = connect(`?key=${encodeURIComponent(query.get('key') ?? '')}`, async (message) => {
    if (!Object.hasOwn(commands, message.do)) return;
    try {
      await commands[message.do](message);
    } catch (e) {
      report(`${message.do}: ${e.stack}`);
    }
  }, () => {
    window.close();
    return false;
  });
  Object.assign(window, { sim, team });  // handy for somebody who looks into this browser
  keepState({ room: () => saveRoom(sim, team) }, query.get('key'));
  if (jobs.length) {
    told = 'The room was started again. The robots go on with what they were doing.';
    team.resume(jobs);
  }
  viewer.start((seconds) => {
    sim.update(seconds);
    team.library.step(seconds);
    for (const worker of pushes) if (!team.busy || worker.isRolling()) push(worker);
    // In between the robots take pictures of their own. These are only to look at.
    team.workers.forEach(({ cameras }, robot) => {
      for (const name of CAMERAS) if (isWatched(robot, name)) cameras[name].update(seconds);
    });
    link.send(reporter.take(status, { told, toldBy, question: questions.info, solving: team.solver.info }));
  }, false);
}

main().catch((e) => {
  console.error(e);
  // The server cannot see this browser's console. It gets to know by the key.
  link = connect(`?key=${encodeURIComponent(query.get('key') ?? '')}`, () => {}, () => false);
  setTimeout(() => {
    report(`The room could not be opened: ${e.stack}`);
    setTimeout(() => window.close(), 500);
  }, 1000);
});
