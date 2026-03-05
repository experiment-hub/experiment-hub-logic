import { FrameworkEdge, isBranchEdge, isPathEdge } from "./edges";
import { shuffle } from "./utils";
import { Context, ExperimentFlow } from "./experiment-flow";
import { FrameworkNode, LoopNode, PathNode } from "./nodes";
import { BaseOperator, ConditionConfig, evaluateCondition } from "./conditions";

export type ExperimentState =
  | { type: "in-node"; node: Exclude<FrameworkNode, PathNode | LoopNode> }
  | {
      type: "in-path";
      node: PathNode;
      nodes: FrameworkNode[];
      step: number;
      inner: ExperimentState;
    }
  | {
      type: "in-loop";
      node: LoopNode;
      values: string[];
      iteration: number;
      inner: ExperimentState;
    };

function getNode(
  experiment: ExperimentFlow,
  nodeId: string,
): FrameworkNode | undefined {
  return experiment.nodes.find((node) => node.id === nodeId);
}

function initialStateByNode(
  experiment: ExperimentFlow,
  context: Context,
  node: FrameworkNode,
): ExperimentState {
  switch (node.type) {
    case "start":
    case "checkpoint":
    case "screen":
    case "branch":
    case "fork": {
      return {
        type: "in-node" as const,
        node,
      };
    }
    case "loop": {
      const edgeToTemplate = experiment.edges.find(
        (edge) => edge.from === node.id,
      );
      if (!edgeToTemplate) {
        throw new Error(
          `No template edge found for loop node with id ${node.id}`,
        );
      }

      const template = getNode(experiment, edgeToTemplate.to);

      if (!template) {
        throw new Error(`Node with id ${edgeToTemplate.to} not found`);
      }

      const values =
        node.props.type === "static"
          ? node.props.values
          : context.data?.[node.props.dataKey.replace("$$", "")] || [];

      return {
        type: "in-loop" as const,
        node,
        values,
        iteration: 0,
        inner: initialStateByNode(experiment, context, template),
      };
    }
    case "path": {
      const edgesToChilds = experiment.edges
        .filter(isPathEdge)
        .filter((edge) => edge.from === node.id)
        .sort((a, b) => a.order - b.order);

      if (edgesToChilds.length === 0) {
        throw new Error(
          `No child edges found for path node with id ${node.id}`,
        );
      }

      const childs = edgesToChilds.map((edge) => {
        const childNode = getNode(experiment, edge.to);
        if (!childNode) {
          throw new Error(`Node with id ${edge.to} not found`);
        }
        return childNode;
      });

      return {
        type: "in-path" as const,
        node,
        nodes: node.props.randomized ? shuffle(childs) : childs,
        step: 0,
        inner: initialStateByNode(experiment, context, childs[0]),
      };
    }
  }
}

function appendContext(context: Context, append: Context): Context {
  const result = { ...context };
  Object.keys(append).forEach((key) => {
    if (result[key] && typeof result[key] === "object") {
      result[key] = { ...result[key], ...append[key] };
    } else {
      result[key] = append[key];
    }
  });
  return result;
}

function selectForkByWeight(forks: { id: string; weigth?: number }[]): string {
  const total = forks.reduce((sum, f) => sum + (f.weigth ?? 1), 0);
  let rand = Math.random() * total;
  for (const fork of forks) {
    rand -= fork.weigth ?? 1;
    if (rand <= 0) return fork.id;
  }
  return forks[forks.length - 1].id;
}

function nextStateViaSequential(
  experiment: ExperimentFlow,
  context: Context,
  fromNodeId: string,
): ExperimentState | null {
  const seqEdge = experiment.edges.find(
    (e) => e.type === "sequential" && e.from === fromNodeId,
  );
  if (!seqEdge) return null;
  const nextNode = getNode(experiment, seqEdge.to);
  if (!nextNode) return null;
  return initialStateByNode(experiment, context, nextNode);
}

// Auto-advance through non-interactive nodes (start, checkpoint, branch, fork)
// so that traverse always lands on the next user-visible screen.
function autoAdvance(
  state: ExperimentState,
  context: Context,
  experiment: ExperimentFlow,
): { state: ExperimentState; context: Context } {
  if (state.type === "in-node" && state.node.type !== "screen") {
    return traverse(state, context, experiment);
  }
  return { state, context };
}

export function traverse(
  state: ExperimentState,
  context: Context,
  experiment: ExperimentFlow,
  data?: any, // used when a screen sends form data
): { state: ExperimentState; context: Context } {
  console.log("Traversing:", { state, context, data });

  switch (state.type) {
    case "in-node": {
      switch (state.node.type) {
        case "start": {
          const newContext = modifyContext(state.node, context);
          const nextState = nextStateViaSequential(
            experiment,
            newContext,
            state.node.id,
          );
          if (!nextState) return { state, context: newContext };
          return autoAdvance(nextState, newContext, experiment);
        }

        case "checkpoint": {
          const newContext = modifyContext(state.node, context);
          const nextState = nextStateViaSequential(
            experiment,
            newContext,
            state.node.id,
          );
          if (!nextState) return { state, context: newContext };
          return autoAdvance(nextState, newContext, experiment);
        }

        case "screen": {
          const newContext = modifyContext(state.node, context, data);
          const nextState = nextStateViaSequential(
            experiment,
            newContext,
            state.node.id,
          );
          if (!nextState) {
            // No sequential edge — we're inside a path or loop.
            // Return the same state reference so the parent container knows to advance.
            return { state, context: newContext };
          }
          return autoAdvance(nextState, newContext, experiment);
        }

        case "branch": {
          // Evaluate each branch's condition in order; fall back to the last branch as default.
          const winner =
            state.node.props.branches.find((b) =>
              evaluateCondition(b.config, context),
            ) ??
            state.node.props.branches[state.node.props.branches.length - 1];

          const newContext = modifyContext(state.node, context, {
            [state.node.id]: winner.id,
          });

          const edgeFrom = `${state.node.id}.${winner.id}`;
          const branchEdge = experiment.edges
            .filter(isBranchEdge)
            .find((e) => e.from === edgeFrom);
          if (!branchEdge)
            throw new Error(`No edge found for branch ${edgeFrom}`);

          const nextNode = getNode(experiment, branchEdge.to);
          if (!nextNode) throw new Error(`Node ${branchEdge.to} not found`);

          const nextState = initialStateByNode(
            experiment,
            newContext,
            nextNode,
          );
          return autoAdvance(nextState, newContext, experiment);
        }

        case "fork": {
          const winnerId = selectForkByWeight(state.node.props.forks);
          const newContext = modifyContext(state.node, context, {
            [state.node.id]: winnerId,
          });

          const edgeFrom = `${state.node.id}.${winnerId}`;
          const forkEdge = experiment.edges.find(
            (e) => e.type === "fork-edge" && e.from === edgeFrom,
          );
          if (!forkEdge) throw new Error(`No edge found for fork ${edgeFrom}`);

          const nextNode = getNode(experiment, forkEdge.to);
          if (!nextNode) throw new Error(`Node ${forkEdge.to} not found`);

          const nextState = initialStateByNode(
            experiment,
            newContext,
            nextNode,
          );
          return autoAdvance(nextState, newContext, experiment);
        }
      }
      break;
    }

    case "in-path": {
      const { state: newInner, context: newContext } = traverse(
        state.inner,
        context,
        experiment,
        data,
      );

      // If the inner state object is unchanged, the inner node had no sequential
      // edge — it's a path-contained screen that signals "advance the path".
      if (newInner === state.inner) {
        const nextStep = state.step + 1;
        if (nextStep < state.nodes.length) {
          const nextNode = state.nodes[nextStep];
          return {
            state: {
              ...state,
              step: nextStep,
              inner: initialStateByNode(experiment, newContext, nextNode),
            },
            context: newContext,
          };
        }
        // All path steps done — exit to the next sequential node.
        const nextState = nextStateViaSequential(
          experiment,
          newContext,
          state.node.id,
        );
        if (!nextState) return { state, context: newContext };
        return autoAdvance(nextState, newContext, experiment);
      }

      return { state: { ...state, inner: newInner }, context: newContext };
    }

    case "in-loop": {
      const { state: newInner, context: newContext } = traverse(
        state.inner,
        context,
        experiment,
        data,
      );

      // Same signal mechanism as in-path: unchanged inner → advance iteration.
      if (newInner === state.inner) {
        const nextIteration = state.iteration + 1;
        if (nextIteration < state.values.length) {
          const templateEdge = experiment.edges.find(
            (e) => e.from === state.node.id,
          );
          if (!templateEdge)
            throw new Error(`No template edge for loop ${state.node.id}`);
          const template = getNode(experiment, templateEdge.to);
          if (!template)
            throw new Error(`Template node ${templateEdge.to} not found`);
          return {
            state: {
              ...state,
              iteration: nextIteration,
              inner: initialStateByNode(experiment, newContext, template),
            },
            context: newContext,
          };
        }
        // All loop iterations done — exit to the next sequential node.
        const nextState = nextStateViaSequential(
          experiment,
          newContext,
          state.node.id,
        );
        if (!nextState) return { state, context: newContext };
        return autoAdvance(nextState, newContext, experiment);
      }

      return { state: { ...state, inner: newInner }, context: newContext };
    }
  }

  return { state, context };
}

// Starts an experiment from a given start node, auto-advancing past the start
// node so the returned state is the first user-visible screen.
export function startExperiment(
  experiment: ExperimentFlow,
  startNodeId: string,
): { state: ExperimentState; context: Context } {
  console.log("Starting experiment with start node:", startNodeId);
  const startNode = getNode(experiment, startNodeId);
  if (!startNode) throw new Error(`Start node "${startNodeId}" not found`);
  console.log("Found start node:", startNode);
  const initialState = initialStateByNode(experiment, {}, startNode);
  console.log("Initial state:", initialState);
  return traverse(initialState, {}, experiment);
}

function modifyContext(
  node: FrameworkNode,
  context: Context,
  data?: any,
  // the data parameter is user by screen/branch/fork
  // screen appends data with answers to the context
  // branch and fork append data with the taken branch/fork
): Context {
  switch (node.type) {
    // The start node initializes the context with the group information
    // e.g. { start: { group: "source=google" } } or { start: { group: "source=facebook" } }
    case "start": {
      const group = node.props
        ? `${node.props.param.key}=${node.props.param.value}`
        : "default";
      return {
        start: { group },
      };
    }
    // The checkpoint node adds a timestamp to the context under the checkpoints key
    // e.g. { checkpoints: { "first-checkpoint": "2024-06-01T12:00:00.000Z" } }
    case "checkpoint": {
      return appendContext(context, {
        checkpoints: {
          [node.id]: new Date().toISOString(),
        },
      });
    }
    // The screen node adds data to the context under the data key
    // This is a WIP because this step should get submitted form data
    //  instead of this "data for ..." string
    case "screen": {
      return appendContext(context, {
        data: {
          [node.props.slug]: data || `data for ${node.props.slug}`,
        },
      });
    }
    // The branch node adds information about the taken branch to the context under the branches key
    // This also a WIP because it should add the specific branch taken (e.g. "branch-age.under-18")
    //    instead of this "branch taken for ..." string
    // e.g. { branches: { "branch-age": "branch taken for branch-age" } }
    case "branch": {
      return appendContext(context, {
        branches: data, // should be something like { "branch-age": "under-18" }
      });
    }
    // The fork node adds information about the taken fork to the context under the forks key
    // This is also a WIP because it should add the specific fork taken (e.g. "fork1.groupA")
    //    instead of this "fork taken for ..." string
    // e.g. { forks: { "fork1": "fork taken for fork1" } }
    case "fork": {
      return appendContext(context, {
        forks: data, // should be something like { "fork1": "fork-version" }
      });
    }
    // Both the loop and the path nodes add data to the context related to the values and order,
    // their childrens' also add info later
    case "path": {
      return appendContext(context, {
        paths: data, // this should look like { "path-regressors": string[] }
      });
    }
    case "loop": {
      return appendContext(context, {
        loops: data, // this should look like { "sports-loop": string[] }
      });
    }
  }
}
