import { FrameworkEdge, isPathEdge } from "./edges";
import { shuffle } from "./utils";
import { ExperimentFlow } from "./experiment-flow";
import { FrameworkNode, LoopNode, PathNode } from "./nodes";

type ExperimentState =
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

interface Context extends Record<any, any> {}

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
  const appendable: Context = {};
  Object.keys(append).forEach((key) => {
    if (context[key] && typeof context[key] === "object") {
      appendable[key] = {
        ...context[key],
        ...append[key],
      };
    }
  });
  return {
    ...context,
    ...appendable,
  };
}

function traverse(
  state: ExperimentState,
  context: Context,
  experiment: ExperimentFlow,
  data?: any, // used when a screen sends form data
): { state: ExperimentState; context: Context } {
  switch (state.type) {
    case "in-node": {
      switch (state.node.type) {
        case "start": {
          // we should search the next node finding the sequential edge
          return { state, context: modifyContext(state.node, context) };
        }
        case "checkpoint": {
          // we should search the next node finding the sequential edge
          // send data to backend and then...
          return { state, context: modifyContext(state.node, context) };
        }
        case "branch": {
          // evaluate branch conditions to get next node
          const winnerBranch = state.node.props.branches[0].id;
          const edgeFrom = `${state.node.id}.${winnerBranch}`;
          // this edge should be either a branchcondition or a branchdefault edge
          return {
            state,
            context: modifyContext(state.node, context, {
              [state.node.id]: winnerBranch,
            }),
          };
        }
        case "fork": {
          // evaluate fork conditions to get next node
          const winnerFork = state.node.props.forks[0].id;
          const edgeFrom = `${state.node.id}.${winnerFork}`;
          // this edge should be a fork edge
          return {
            state,
            context: modifyContext(state.node, context, {
              [state.node.id]: winnerFork,
            }),
          };
        }
        case "screen": {
          // if this screen is inside a path or loop we wont find a next node here
          // so what we do here depends on that, if its inside a path or loop we just
          // update the context with the screen data and should do something to continue
          // in the path flow
          return { state, context };
        }
      }
    }
    case "in-path": {
      // here we should check if we have more nodes in the path
      // if we do we continue with the next one if not we should
      // seach for the edge that takes us out of this path
      return { state, context };
    }
    case "in-loop": {
      // here we should check if we have more iterations to do
      // if we do we continue with the next one if not we should
      // seach for the edge that takes us out of this loop
      return { state, context };
    }
  }

  // placeholder
  return { state, context };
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
