import java.net.URL; import javax.net.ssl.HttpsURLConnection;
public class TlsProbe { public static void main(String[] a) throws Exception {
  try { HttpsURLConnection c=(HttpsURLConnection)new URL(a[0]).openConnection(); c.setConnectTimeout(5000); c.setReadTimeout(5000);
  System.out.println("OK "+c.getResponseCode()); } catch (Exception e) { System.out.println("FAIL "+e); } } }
