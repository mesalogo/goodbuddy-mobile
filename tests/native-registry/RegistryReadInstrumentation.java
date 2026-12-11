package org.goodbuddy.test.registryreader;

import android.app.Activity;
import android.app.Instrumentation;
import android.os.Bundle;
import android.util.Base64;

/** Runs the same read-only test in an isolated Android process. */
public final class RegistryReadInstrumentation extends Instrumentation {
  private Bundle arguments;
  @Override public void onCreate(Bundle args) {
    super.onCreate(args);
    arguments=args;
    start();
  }
  @Override public void onStart() {
    Bundle result=new Bundle();
    try {
      String message=RegistryReadTest.check(Integer.parseInt(arguments.getString("port")),
          arguments.getString("pin"), arguments.getString("credential"),
          arguments.getString("mode"), Base64.decode(arguments.getString("expected"), Base64.DEFAULT));
      result.putString("stream","\n"+message+"\n");
      finish(Activity.RESULT_OK,result);
    } catch(Throwable error) {
      result.putString("stream","\nFAIL "+error.getClass().getSimpleName()+"\n");
      finish(Activity.RESULT_CANCELED,result);
    }
  }
}
