import Component from "@glimmer/component";
import { restartableTask } from "ember-concurrency";

export default class extends Component {
  watchPosts = restartableTask(async () => {
    // `connection[Symbol.asyncDispose]()` is called (and awaited) when the task
    // completes, throws an error or is canceled.
    await using connection = await connect("/posts");

    while (true) {
      this.post = await connection.nextMessage();
    }
  });
}
