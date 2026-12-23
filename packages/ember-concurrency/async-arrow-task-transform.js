/* eslint-env node */
const {
  yieldExpression,
  functionExpression,
  isArrowFunctionExpression,
  isVariableDeclaration,
  stringLiteral,
  nullLiteral,
  identifier,
  blockStatement,
  returnStatement,
  objectExpression,
  objectProperty,
  thisExpression,
  arrowFunctionExpression,
  callExpression,
  cloneNode,
  memberExpression,
  variableDeclaration,
  variableDeclarator,
} = require('@babel/types');

const { addNamed } = require('@babel/helper-module-imports');

const FACTORY_FUNCTION_BUFFER_POLICY_MAPPING = {
  task: null,
  restartableTask: 'restartable',
  dropTask: 'drop',
  keepLatestTask: 'keepLatest',
  enqueueTask: 'enqueue',
};

function resolveImport(path) {
  if (!path.node) {
    return;
  }

  if (path.node.type === 'Identifier') {
    let binding = path.scope.getBinding(path.node.name);

    if (binding && binding.kind === 'module') {
      let { node, parent } = binding.path;

      return {
        source: parent.source.value,
        isNamespace: node.type === 'ImportNamespaceSpecifier',
        isDefault: node.type === 'ImportDefaultSpecifier',
        isNamed: node.type === 'ImportSpecifier',
        name: node.type === 'ImportSpecifier' && node.imported.name,
      };
    }
  }
}

function isTaskFactoryFunctionImport(resolved) {
  return (
    resolved.isNamed &&
    resolved.source === 'ember-concurrency' &&
    resolved.name in FACTORY_FUNCTION_BUFFER_POLICY_MAPPING
  );
}

function taskFactoryFunction(path) {
  let resolved;
  if ((resolved = resolveImport(path))) {
    return isTaskFactoryFunctionImport(resolved) && resolved.name;
  }
  return false;
}

const TransformAsyncMethodsIntoGeneratorMethods = {
  /**
   * @param {babel.NodePath<babel.types.ClassProperty>} path
   */
  ClassProperty(path, state) {
    // Check for `myTask = task()`
    const value = path.node.value;
    if (value && value.type === 'CallExpression') {
      let factoryFunctionName = taskFactoryFunction(path.get('value.callee'));
      if (!factoryFunctionName) {
        return;
      }

      // Thus far, we've established that value is `myTask = task(...)`.
      // Now we need to check if the last argument is an async ArrowFunctionExpression,
      // possibly wrapped in other modifier functions such as `waitFor()`

      // If there are modifier functions applied, this will capture the
      // top-level one
      let rootModifierPath;

      let maybeAsyncArrowPath = path.get(
        `value.arguments.${value.arguments.length - 1}`,
      );
      while (maybeAsyncArrowPath && maybeAsyncArrowPath.node) {
        const maybeAsyncArrow = maybeAsyncArrowPath.node;

        if (
          maybeAsyncArrow.type === 'ArrowFunctionExpression' &&
          maybeAsyncArrow.async
        ) {
          // It's an async arrow function, so convert it
          convertFunctionExpressionIntoGenerator(
            maybeAsyncArrowPath,
            rootModifierPath,
            state,
            factoryFunctionName,
          );
          break;
        } else if (maybeAsyncArrow.type === 'CallExpression') {
          // It's a call expression, so save it as the modifier functions root
          // if we don't already have one and then traverse into it
          rootModifierPath = rootModifierPath || maybeAsyncArrowPath;
          maybeAsyncArrowPath = maybeAsyncArrowPath.get('arguments.0');
        } else {
          break;
        }
      }
    }
  },
};

function convertFunctionExpressionIntoGenerator(
  taskFnPath,
  rootModifierPath,
  state,
  factoryFunctionName,
) {
  if (taskFnPath && taskFnPath.node.async) {
    if (isArrowFunctionExpression(taskFnPath)) {
      // At this point we have something that looks like
      //
      //    foo = task(this?, {}?, async () => {})
      //
      // or (if there are modifier functions applied)
      //
      //    foo = task(this?, {}?, modifier1(modifier2(async () => {})))
      //
      // and we need to convert it to
      //
      //    foo = buildTask(contextFn, options | null, taskName, bufferPolicyName?)
      //
      // where conextFn is
      //
      //    () => ({ context: this, generator: function * () { ... } })
      //
      // or (if there are modifier functions applied)
      //
      //    () => ({ context: this, generator: modifier1(modifier2(function * () { ... } })))

      // Before we start moving things around, let's save off the task()
      // CallExpression path
      const taskPath = (rootModifierPath || taskFnPath).parentPath;

      // Track the factory function name so we can remove its import later
      if (!state._usedTaskFactories) {
        state._usedTaskFactories = new Set();
      }
      state._usedTaskFactories.add(factoryFunctionName);

      // Transform the async arrow task function into a generator function
      // (we'll do the actual transformation of `await`s into `yield`s below)
      let asyncArrowFnBody = taskFnPath.node.body;
      if (asyncArrowFnBody.type !== 'BlockStatement') {
        // Need to convert `async () => expr` with `async () => { return expr }`
        asyncArrowFnBody = blockStatement([returnStatement(asyncArrowFnBody)]);
      }

      const taskGeneratorFn = functionExpression(
        taskFnPath.node.id,
        taskFnPath.node.params,
        asyncArrowFnBody,
        true,
      );

      // Replace the async arrow task function with the generator function
      // in-place in the tree (and update `taskFnPath` to point to the new,
      // generator, task function)
      taskFnPath = taskFnPath.replaceWith(taskGeneratorFn)[0];

      const contextFn = arrowFunctionExpression(
        [],
        objectExpression([
          objectProperty(identifier('context'), thisExpression()),
          objectProperty(
            identifier('generator'),
            // We've swapped out the task fn for a generator function, possibly
            // inside some modifier functions. Now we want to move that whole
            // tree, including any modifier functions, into this generator
            // property.
            (rootModifierPath || taskFnPath).node,
          ),
        ]),
      );

      // Add an import to buildTask (if one hasn't already been added)
      if (!state._buildTaskImport) {
        state._buildTaskImport = addNamed(
          state.root,
          'buildTask',
          'ember-concurrency/async-arrow-runtime',
        );
      }

      const originalArgs = taskPath.node.arguments;

      // task(this, async() => {}) was the original API, but we don't actually
      // need the `this` arg (we determine the `this` context from the contextFn async arrow fn)
      if (originalArgs[0] && originalArgs[0].type === 'ThisExpression') {
        originalArgs.shift();
      }

      const taskName = extractTaskNameFromClassProperty(taskPath);
      let optionsOrNull;

      // remaining args should either be [options, async () => {}] or [async () => {}]
      switch (originalArgs.length) {
        case 1:
          optionsOrNull = nullLiteral();
          break;
        case 2:
          optionsOrNull = originalArgs[0];
          break;
        default:
          throw new Error(
            `The task() syntax you're using for the task named ${taskName} is incorrect.`,
          );
      }

      // Push buffer policy name to `buildTask()`
      const bufferPolicyName =
        FACTORY_FUNCTION_BUFFER_POLICY_MAPPING[factoryFunctionName];

      // buildTask(contextFn, options | null, taskName, bufferPolicyName?)
      const buildTaskCall = callExpression(
        identifier(state._buildTaskImport.name),
        [
          contextFn,
          optionsOrNull,
          stringLiteral(taskName),
          bufferPolicyName ? stringLiteral(bufferPolicyName) : nullLiteral(),
        ],
      );

      let newPath = taskPath.replaceWith(buildTaskCall)[0];
      newPath.traverse({
        FunctionExpression(path) {
          // We're looking for the (non-async) generator function that we created
          // from the async arrow task function above. Its body still contains
          // the original `await`s.
          if (path.node.generator && !path.node.async) {
            path.traverse(TransformAwaitIntoYield, state);
          }
        },
      });
    }
  }
}

const TransformAwaitIntoYield = {
  Function(path) {
    // This ensures we don't recurse into more deeply nested functions that
    // aren't supposed to be converted from await -> yield.
    path.skip();
  },
  AwaitExpression(path) {
    path.replaceWith(yieldExpression(path.get('argument').node));
  },

  // `for (await using x of xs) { ... }` disposes `x` after every iteration, so
  // move the declaration into the loop body and let BlockStatement handle it:
  //
  //    for (const _x of xs) { await using x = _x; { ... } }
  //
  // The original body stays in its own block as it's allowed to shadow `x`.
  ForOfStatement(path) {
    const { left, body } = path.node;
    if (!isAwaitUsing(left)) {
      return;
    }

    const { id } = left.declarations[0];
    const tmpId = path.scope.generateUidIdentifier(id.name);
    path.node.left = variableDeclaration('const', [variableDeclarator(tmpId)]);
    path.node.body = blockStatement([
      variableDeclaration('await using', [
        variableDeclarator(id, cloneNode(tmpId)),
      ]),
      body,
    ]);
  },

  // `for (await using x = y; ...; ...) { ... }` disposes `x` once, when the loop
  // is done, so move the declaration in front of the loop:
  //
  //    { await using x = y; for (; ...; ...) { ... } }
  ForStatement(path) {
    const { init } = path.node;
    if (!isAwaitUsing(init)) {
      return;
    }

    // Labels have to stay attached to the loop for `continue label` to work
    let loopPath = path;
    while (loopPath.parentPath.isLabeledStatement()) {
      loopPath = loopPath.parentPath;
    }

    path.node.init = null;
    loopPath.replaceWith(blockStatement([init, loopPath.node]));
  },

  // `await using` isn't valid in a (non-async) generator function, so convert
  //
  //    { await using x = y; ... }
  //
  // to
  //
  //    {
  //      var _usingCtx = babelHelpers.usingCtx();
  //      try {
  //        const x = _usingCtx.a(y);
  //        ...
  //      } catch (_err) {
  //        _usingCtx.e = _err;
  //      } finally {
  //        await _usingCtx.d();
  //      }
  //    }
  //
  // in which the `await` then gets converted by AwaitExpression above.
  //
  // This is what @babel/plugin-transform-explicit-resource-management does
  // too. When a task is canceled, ember-concurrency calls
  // `.return()` on the generator, which runs the `finally` block and waits for
  // what it yields, so resources are also disposed upon cancelation.
  BlockStatement(path, state) {
    const { body, directives } = path.node;
    if (!body.some(isAwaitUsing)) {
      return;
    }

    const ctx = path.scope.generateUidIdentifier('usingCtx');

    for (const node of body) {
      // Any sync `using` in the same block needs to be converted as well, since
      // resources have to be disposed in the reverse order of declaration.
      // Blocks with only sync `using` are valid in generators, so those are
      // left for the browser (or other Babel plugins) to deal with.
      if (!isAwaitUsing(node) && !isSyncUsing(node)) {
        continue;
      }

      const method = identifier(isAwaitUsing(node) ? 'a' : 'u');
      node.kind = 'const';
      for (const declarator of node.declarations) {
        declarator.init = callExpression(
          memberExpression(cloneNode(ctx), cloneNode(method)),
          [declarator.init],
        );
      }
    }

    const statements = state.buildDisposalScope({
      ctx,
      usingCtx: state.addHelper('usingCtx'),
      body,
      err: path.scope.generateUidIdentifier('err'),
    });
    path.replaceWith(blockStatement(statements, directives));
  },
};

function isAwaitUsing(node) {
  return isVariableDeclaration(node) && node.kind === 'await using';
}

function isSyncUsing(node) {
  return isVariableDeclaration(node) && node.kind === 'using';
}

/**
 * Extract the name of the task, e.g. `foo = task(async () => {})` has a task name of "foo".
 * Classic ember-concurrency APIs (and decorators-based ones) know the name of the task, which we
 * used for error messages and other diagnostic / debugging functionality, but the newer
 * `foo = task(async () => {})` API needs a bit of help from this transform to determine the name;
 * in this method we extract the name from the ClassProperty assignment so that we can pass it in
 * to the options hash when constructing the Task.
 *
 * @param {babel.NodePath<babel.types.CallExpression>} taskPath
 * @returns {string | null}
 */
function extractTaskNameFromClassProperty(taskPath) {
  const maybeClassPropertyPath = taskPath.parentPath;
  if (
    maybeClassPropertyPath &&
    maybeClassPropertyPath.node.type === 'ClassProperty'
  ) {
    return maybeClassPropertyPath.node.key.name;
  }
  return null;
}

/**
 * Clean up unused task factory function imports from ember-concurrency.
 * This handles both complete import removal and partial import removal.
 *
 * @param {babel.NodePath} programPath - The program root path
 * @param {Set<string>} usedTaskFactories - Set of task factory names that were transformed
 */
function cleanupUnusedTaskFactoryImports(programPath, usedTaskFactories) {
  if (!usedTaskFactories || usedTaskFactories.size === 0) {
    return;
  }

  programPath.traverse({
    ImportDeclaration(path) {
      const importSource = path.node.source.value;
      if (importSource !== 'ember-concurrency') {
        return;
      }

      const specifiers = path.node.specifiers;
      const remainingSpecifiers = [];

      for (const specifier of specifiers) {
        if (
          specifier.type === 'ImportSpecifier' &&
          usedTaskFactories.has(specifier.imported.name)
        ) {
          // This is a task factory function that was transformed, so remove it
          continue;
        } else {
          // Keep this import specifier
          remainingSpecifiers.push(specifier);
        }
      }

      if (remainingSpecifiers.length === 0) {
        // Remove the entire import declaration if no specifiers remain
        path.remove();
      } else if (remainingSpecifiers.length < specifiers.length) {
        // Update the import declaration with remaining specifiers
        path.node.specifiers = remainingSpecifiers;
      }
    },
  });
}

module.exports = function asyncArrowTaskTransform(api) {
  api.assertVersion('^7.0.0 || ^8.0.0');

  const buildDisposalScope = api.template.statements(`
    var %%ctx%% = %%usingCtx%%();
    try {
      %%body%%
    } catch (%%err%%) {
      %%ctx%%.e = %%err%%;
    } finally {
      await %%ctx%%.d();
    }
  `);

  return {
    name: 'transform-ember-concurrency-async-function-tasks',

    // Some of the transforms below need to run at an earlier time than other Babel transforms
    // that might be running. In order to facilitate this, we start from the more "root" AST node
    // of the ClassDeclaration/ClassExpression, and traverse its children to find the nodes
    // we'd likee to transform, rather than specifying those node types directly; if we had done
    // the latter, it's more likely that other Babel plugins would be have transformed these
    // AST nodes in a way that would break out transforms.
    visitor: {
      Program: {
        enter(path, state) {
          // Stash the program root on state so that it's easier to dynamically inject `import` later on
          state.root = path;
          state.buildDisposalScope = buildDisposalScope;

          path.traverse(
            {
              ClassDeclaration(path, innerState) {
                path.traverse(
                  TransformAsyncMethodsIntoGeneratorMethods,
                  innerState,
                );
              },

              ClassExpression(path, innerState) {
                path.traverse(
                  TransformAsyncMethodsIntoGeneratorMethods,
                  innerState,
                );
              },
            },
            state,
          );
        },
        exit(path, state) {
          // Clean up unused task factory imports after all transformations are complete
          cleanupUnusedTaskFactoryImports(path, state._usedTaskFactories);
        },
      },
    },
  };
};
