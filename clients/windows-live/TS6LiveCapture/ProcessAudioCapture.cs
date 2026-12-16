using System;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using NAudio.Wave;

// Windows WASAPI application loopback: include only the selected process tree.
// This implementation deliberately does not fall back to system audio on error.
public sealed class ProcessAudioCapture : IWaveIn {
    readonly int pid;
    readonly ManualResetEvent stop = new(false);
    readonly TaskCompletionSource<bool> ready = new(TaskCreationOptions.RunContinuationsAsynchronously);
    Thread? thread;
    public ProcessAudioCapture(int pid) { if(pid<=0)throw new ArgumentOutOfRangeException(nameof(pid)); this.pid=pid; }
    public WaveFormat WaveFormat {get=>new WaveFormat(44100,16,2);set=>throw new NotSupportedException();}
    public event EventHandler<WaveInEventArgs>? DataAvailable;
    public event EventHandler<StoppedEventArgs>? RecordingStopped;
    public void StartRecording(){
        if(thread!=null)throw new InvalidOperationException("Audio capture already started");
        thread=new Thread(Run){IsBackground=true,Name="TS6 WASAPI process loopback"};
        thread.SetApartmentState(ApartmentState.MTA); thread.Start();
        try{ready.Task.WaitAsync(TimeSpan.FromSeconds(10)).GetAwaiter().GetResult();}catch{stop.Set();throw;}
    }
    public void StopRecording(){stop.Set();thread?.Join(3000);}
    public void Dispose(){StopRecording();if(thread==null || !thread.IsAlive)stop.Dispose();}
    static void Check(int hr){if(hr<0)Marshal.ThrowExceptionForHR(hr);}
    static void Release(object? obj){try{if(obj!=null && Marshal.IsComObject(obj))Marshal.ReleaseComObject(obj);}catch{}}
    void Run(){
        IAudioClient? client=null; ICaptureClient? capture=null; Exception? error=null;
        IntPtr parameters=IntPtr.Zero, variant=IntPtr.Zero, fmt=IntPtr.Zero;
        IActivateOperation? op=null; Activation? handler=null; bool started=false, activated=false;
        using var sample=new AutoResetEvent(false);
        try{
            if(!OperatingSystem.IsWindowsVersionAtLeast(10,0,20348))throw new PlatformNotSupportedException("Windows process audio capture needs Windows 11 / build 20348 or newer.");
            // AUDIOCLIENT_ACTIVATION_PARAMS (type=process loopback, PID, include tree).
            parameters=Marshal.AllocHGlobal(12);Marshal.WriteInt32(parameters,0,1);Marshal.WriteInt32(parameters,4,pid);Marshal.WriteInt32(parameters,8,0);
            variant=Marshal.AllocHGlobal(24);for(int i=0;i<24;i++)Marshal.WriteByte(variant,i,0);
            Marshal.WriteInt16(variant,0,65); // VT_BLOB
            Marshal.WriteInt32(variant,8,12);Marshal.WriteIntPtr(variant,IntPtr.Size==8?16:12,parameters);
            Guid iid=typeof(IAudioClient).GUID;handler=new Activation();
            Check(ActivateAudioInterfaceAsync("VAD\\Process_Loopback",ref iid,variant,handler,out op));
            // Do not free activation buffers until the asynchronous operation completes.
            if(Task.WhenAny(handler.Result.Task,Task.Delay(8000)).GetAwaiter().GetResult()!=handler.Result.Task)throw new TimeoutException("Process audio activation timed out.");
            activated=true; client=(IAudioClient)handler.Result.Task.GetAwaiter().GetResult();
            // WAVEFORMATEX, 16-bit PCM 44.1 kHz stereo (Microsoft sample format).
            fmt=Marshal.AllocHGlobal(18);Marshal.WriteInt16(fmt,0,1);Marshal.WriteInt16(fmt,2,2);Marshal.WriteInt32(fmt,4,44100);Marshal.WriteInt32(fmt,8,176400);Marshal.WriteInt16(fmt,12,4);Marshal.WriteInt16(fmt,14,16);Marshal.WriteInt16(fmt,16,0);
            Check(client.Initialize(0,0x00020000u|0x00040000u|0x80000000u,0,0,fmt,IntPtr.Zero));
            Guid captureIid=typeof(ICaptureClient).GUID;Check(client.GetService(ref captureIid,out var service));capture=(ICaptureClient)service;
            Check(client.SetEventHandle(sample.SafeWaitHandle.DangerousGetHandle()));
            Check(client.Start());started=true;ready.TrySetResult(true);
            var waits=new WaitHandle[]{stop,sample};
            while(WaitHandle.WaitAny(waits,100)!=0){
                Check(capture.GetNextPacketSize(out uint frames));
                while(frames>0 && !stop.WaitOne(0)){
                    Check(capture.GetBuffer(out var data,out uint count,out uint flags,out _,out _));
                    try{
                        if(count>441000)throw new InvalidOperationException("Invalid audio packet size");
                        int bytes=checked((int)count*4);var packet=new byte[bytes];
                        if((flags&2)==0 && data!=IntPtr.Zero)Marshal.Copy(data,packet,0,bytes);
                        if(bytes!=0)DataAvailable?.Invoke(this,new WaveInEventArgs(packet,bytes));
                    }finally{Check(capture.ReleaseBuffer(count));}
                    Check(capture.GetNextPacketSize(out frames));
                }
            }
        }catch(Exception ex){error=ex;ready.TrySetException(ex);}
        finally{
            if(started && client!=null){try{client.Stop();}catch{}}
            Release(capture);Release(client);Release(op);GC.KeepAlive(handler);
            if(fmt!=IntPtr.Zero)Marshal.FreeHGlobal(fmt);
            // A timed-out native activation can still complete; keep its memory until worker exit.
            if(activated || op==null){if(variant!=IntPtr.Zero)Marshal.FreeHGlobal(variant);if(parameters!=IntPtr.Zero)Marshal.FreeHGlobal(parameters);}
            RecordingStopped?.Invoke(this,new StoppedEventArgs(error));
        }
    }
    [DllImport("Mmdevapi.dll",CharSet=CharSet.Unicode,ExactSpelling=true)]
    static extern int ActivateAudioInterfaceAsync([MarshalAs(UnmanagedType.LPWStr)] string path,ref Guid iid,IntPtr activation,[MarshalAs(UnmanagedType.Interface)] IActivationHandler handler,out IActivateOperation operation);
    [ComImport,Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IActivateOperation { [PreserveSig] int GetActivateResult(out int hr,[MarshalAs(UnmanagedType.IUnknown)] out object value); }
    [ComVisible(true),Guid("41D949AB-9862-444A-80F6-C261334DA5EB"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IActivationHandler { [PreserveSig] int ActivateCompleted(IActivateOperation operation); }
    [ComVisible(true),Guid("94EA2B94-E9CC-49E0-C0FF-EE64CA8F5B90"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IAgileObject { }
    [ComVisible(true),ClassInterface(ClassInterfaceType.None)]
    public sealed class Activation : IActivationHandler,IAgileObject {
        public TaskCompletionSource<object> Result {get;}=new(TaskCreationOptions.RunContinuationsAsynchronously);
        public int ActivateCompleted(IActivateOperation operation){try{Check(operation.GetActivateResult(out int hr,out var value));Check(hr);Result.TrySetResult(value);}catch(Exception ex){Result.TrySetException(ex);}return 0;}
    }
    [ComImport,Guid("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioClient {
        [PreserveSig] int Initialize(int mode,uint flags,long duration,long periodicity,IntPtr format,IntPtr session);
        [PreserveSig] int GetBufferSize(out uint frames);
        [PreserveSig] int GetStreamLatency(out long latency);
        [PreserveSig] int GetCurrentPadding(out uint frames);
        [PreserveSig] int IsFormatSupported(int mode,IntPtr format,out IntPtr closest);
        [PreserveSig] int GetMixFormat(out IntPtr format);
        [PreserveSig] int GetDevicePeriod(out long defaultPeriod,out long minimumPeriod);
        [PreserveSig] int Start(); [PreserveSig] int Stop(); [PreserveSig] int Reset();
        [PreserveSig] int SetEventHandle(IntPtr handle);
        [PreserveSig] int GetService(ref Guid iid,[MarshalAs(UnmanagedType.IUnknown)] out object service);
    }
    [ComImport,Guid("C8ADBD64-E71E-48A0-A4DE-185C395CD317"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface ICaptureClient {
        [PreserveSig] int GetBuffer(out IntPtr data,out uint frames,out uint flags,out ulong position,out ulong qpc);
        [PreserveSig] int ReleaseBuffer(uint frames);
        [PreserveSig] int GetNextPacketSize(out uint frames);
    }
}
