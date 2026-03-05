import { experiment } from "./experiment-flow";
import { startExperiment, traverse } from "./flow-traversal";

const a = startExperiment(experiment, "start-google");
console.log(a);
const r1 = traverse(a.state, a.context, experiment, {});
console.log(r1);
const r2 = traverse(r1.state, r1.context, experiment, {
  age: 18,
});
console.log(r2);
const r3 = traverse(r2.state, r2.context, experiment, {});
console.log(r3);
const b = traverse(r3.state, r3.context, experiment, {});
console.log(b);
const x = traverse(b.state, b.context, experiment, {});
console.log(x);
